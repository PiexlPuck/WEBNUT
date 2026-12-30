"""Managed host registry, ARP MAC lookup, per-host policies, and SSH/SFTP deployment endpoints."""

from __future__ import annotations

import asyncio
import re
import secrets
from fastapi import APIRouter, HTTPException, Request

from app.database import compute_openssh_fingerprint, fetch_public_hosts, utc_now_iso
from app.models.schemas import (
    SECRET_MASK,
    ArpLookupRequest,
    ArpLookupResponse,
    GeneratedConfigFile,
    HostCreate,
    HostRecord,
    HostTestRunRequest,
    HostTestRunResponse,
    HostUpdate,
    ManualWakeRequest,
    NutClientConfigResponse,
    SshDeployRequest,
    SshDeployResponse,
    SshPublicKeyResponse,
    SshTestRequest,
    WolDiagnosticResponse,
)
from app.nut.client_config import detect_local_lan_ip
from app.nut.client_config_store import upsert_client_config_record
from app.services.ssh_deployer import (
    build_remote_client_files,
    deploy_nut_client_ssh,
    test_ssh_connection,
)
from app.wol.magic_packet import discover_lan_broadcasts, normalize_mac, send_wol_packet
from app.wol.network import resolve_mac_from_arp

router = APIRouter(prefix="/api/hosts", tags=["hosts"])


def _slugify_virtual_ups(name: str, fallback_id: int | None = None) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", name.strip()).strip("_").lower()
    if slug:
        return slug[:48]
    return f"host_{fallback_id or 1}"


async def _ensure_non_colliding_virtual_ups(
    request: Request,
    db,
    candidate: str,
    exclude_host_id: int | None,
    explicit: bool,
) -> str:
    """Prevent virtual_ups_name from hijacking a physical UPS stream or another host's stream."""
    physical_names: set[str] = set()
    nut_mgr = getattr(request.app.state, "nut_manager", None)
    if nut_mgr is not None:
        try:
            ups_parsed, _ = nut_mgr.read_config("ups.conf", mask_secrets=True)
            for u in ups_parsed.get("ups_list", []):
                if u.get("name"):
                    physical_names.add(str(u["name"]).strip().lower())
        except Exception:
            pass
    orch = getattr(request.app.state, "orchestrator", None)
    if orch is not None:
        for u in (orch.latest_telemetry or {}).get("ups_list", []):
            if u.get("name"):
                physical_names.add(str(u["name"]).strip().lower())

    host_rows = await db.fetch_all("SELECT id, virtual_ups_name FROM hosts")
    used_virtual: set[str] = set()
    for hr in host_rows:
        if exclude_host_id is not None and int(hr["id"]) == int(exclude_host_id):
            continue
        vn = str(hr.get("virtual_ups_name") or "").strip().lower()
        if vn:
            used_virtual.add(vn)

    low = candidate.strip().lower()
    if low not in physical_names and low not in used_virtual:
        return candidate

    if explicit:
        reason = "physical UPS stream" if low in physical_names else "another managed host"
        raise HTTPException(
            status_code=409,
            detail=f"Client UPS Name '{candidate}' conflicts with {reason}. Choose a distinct stream name.",
        )

    base = f"{candidate[:42]}_host" if low in physical_names else candidate[:42]
    if base.lower() not in physical_names and base.lower() not in used_virtual:
        return base
    idx = 2
    while True:
        cand = f"{base}_{idx}"
        if cand.lower() not in physical_names and cand.lower() not in used_virtual:
            return cand
        idx += 1


def _row_to_host(row: dict) -> HostRecord:
    pw_enc = str(row.get("ssh_password_enc") or "")
    sudo_enc = str(row.get("ssh_sudo_password_enc") or "")
    key_enc = str(row.get("ssh_private_key_enc") or "")
    host_key = str(row.get("ssh_host_key") or "")
    auth_raw = str(row.get("ssh_auth_type") or "password")
    ssh_auth_type = "key" if auth_raw == "key" else "password"
    relay_raw = row.get("wol_repeater_node_id")
    return HostRecord(
        id=int(row["id"]),
        name=row["name"],
        ip_or_host=row["ip_or_host"],
        mac_address=row["mac_address"],
        subnet_broadcast=row["subnet_broadcast"],
        boot_priority=int(row["boot_priority"]),
        stagger_delay_sec=int(row["stagger_delay_sec"]),
        check_method=row["check_method"],
        check_port=row["check_port"],
        boot_timeout_sec=int(row["boot_timeout_sec"]),
        retry_interval_sec=int(row["retry_interval_sec"]),
        max_retries=int(row["max_retries"]),
        always_wake=bool(row["always_wake"]),
        enabled=bool(row["enabled"]),
        nut_client_enabled=bool(row.get("nut_client_enabled", 0)),
        nut_client_platform=row.get("nut_client_platform") or "linux_debian",
        nut_ups_name=row.get("nut_ups_name") or "",
        nut_client_user=row.get("nut_client_user") or "",
        virtual_ups_name=row.get("virtual_ups_name") or _slugify_virtual_ups(row["name"], row["id"]),
        wake_min_battery_charge=(
            float(row["wake_min_battery_charge"])
            if row.get("wake_min_battery_charge") is not None
            else None
        ),
        shutdown_mode=row.get("shutdown_mode") or "nut_stream",
        shutdown_battery_pct=(
            float(row["shutdown_battery_pct"])
            if row.get("shutdown_battery_pct") is not None
            else None
        ),
        shutdown_ob_delay_sec=(
            int(row["shutdown_ob_delay_sec"])
            if row.get("shutdown_ob_delay_sec") is not None
            else None
        ),
        disconnect_policy=row.get("disconnect_policy") or "inherit",
        disconnect_grace_sec=(
            int(row["disconnect_grace_sec"])
            if row.get("disconnect_grace_sec") is not None
            else None
        ),
        ssh_port=int(row.get("ssh_port") or 22),
        ssh_username=str(row.get("ssh_username") or ""),
        ssh_password=SECRET_MASK if pw_enc else "",
        ssh_sudo_password=SECRET_MASK if sudo_enc else "",
        ssh_shutdown_cmd=str(row.get("ssh_shutdown_cmd") or "sudo -S shutdown -h now"),
        ssh_auth_type=ssh_auth_type,  # type: ignore[arg-type]
        ssh_private_key=SECRET_MASK if key_enc else "",
        wol_repeater_node_id=int(relay_raw) if relay_raw is not None else None,
        ssh_password_configured=bool(pw_enc),
        ssh_private_key_configured=bool(key_enc),
        ssh_host_key_pinned=bool(host_key),
        ssh_host_key_fingerprint=compute_openssh_fingerprint(host_key) if host_key else "",
        is_online=bool(row["is_online"]),
        last_seen_at=row["last_seen_at"],
        was_online_before_outage=bool(row["was_online_before_outage"]),
        wake_state=row["wake_state"],
        wake_attempt=int(row["wake_attempt"]),
        last_wake_error=row["last_wake_error"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


@router.get("", response_model=list[HostRecord])
async def list_hosts(request: Request) -> list[HostRecord]:
    rows = await request.app.state.db.fetch_all(
        "SELECT * FROM hosts ORDER BY boot_priority ASC, id ASC"
    )
    return [_row_to_host(r) for r in rows]


@router.post("", response_model=HostRecord, status_code=201)
async def create_host(payload: HostCreate, request: Request) -> HostRecord:
    try:
        mac = normalize_mac(payload.mac_address)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    if payload.check_method == "tcp" and not payload.check_port:
        raise HTTPException(status_code=422, detail="check_port is required when check_method is 'tcp'")

    secret_box = request.app.state.secret_box
    pw_enc = secret_box.encrypt(payload.ssh_password) if payload.ssh_password else ""
    sudo_enc = secret_box.encrypt(payload.ssh_sudo_password) if payload.ssh_sudo_password else ""
    key_enc = (
        secret_box.encrypt(payload.ssh_private_key)
        if payload.ssh_private_key and payload.ssh_private_key != SECRET_MASK
        else ""
    )
    v_ups_explicit = bool(payload.virtual_ups_name.strip())
    v_ups = payload.virtual_ups_name.strip() or _slugify_virtual_ups(payload.name)

    now = utc_now_iso()
    db = request.app.state.db
    v_ups = await _ensure_non_colliding_virtual_ups(request, db, v_ups, None, v_ups_explicit)
    host_id = await db.execute(
        """
        INSERT INTO hosts (
            name, ip_or_host, mac_address, subnet_broadcast, boot_priority,
            stagger_delay_sec, check_method, check_port, boot_timeout_sec,
            retry_interval_sec, max_retries, always_wake, enabled,
            nut_client_enabled, nut_client_platform, nut_ups_name, nut_client_user,
            virtual_ups_name, wake_min_battery_charge, shutdown_mode,
            shutdown_battery_pct, shutdown_ob_delay_sec, disconnect_policy,
            disconnect_grace_sec, ssh_port, ssh_username, ssh_password_enc,
            ssh_sudo_password_enc, ssh_shutdown_cmd,
            ssh_auth_type, ssh_private_key_enc, wol_repeater_node_id,
            created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            payload.name.strip(),
            payload.ip_or_host.strip(),
            mac,
            payload.subnet_broadcast,
            payload.boot_priority,
            payload.stagger_delay_sec,
            payload.check_method,
            payload.check_port,
            payload.boot_timeout_sec,
            payload.retry_interval_sec,
            payload.max_retries,
            1 if payload.always_wake else 0,
            1 if payload.enabled else 0,
            1 if payload.nut_client_enabled else 0,
            payload.nut_client_platform,
            payload.nut_ups_name.strip(),
            payload.nut_client_user.strip(),
            v_ups,
            payload.wake_min_battery_charge,
            payload.shutdown_mode,
            payload.shutdown_battery_pct,
            payload.shutdown_ob_delay_sec,
            payload.disconnect_policy,
            payload.disconnect_grace_sec,
            payload.ssh_port,
            payload.ssh_username.strip(),
            pw_enc,
            sudo_enc,
            payload.ssh_shutdown_cmd.strip() or "sudo -S shutdown -h now",
            payload.ssh_auth_type,
            key_enc,
            payload.wol_repeater_node_id,
            now,
            now,
        ),
    )
    await request.app.state.event_log.record(
        "hosts",
        "info",
        "host_created",
        f"Added managed host '{payload.name}' ({payload.ip_or_host}, {mac})",
        {"host_id": host_id, "virtual_ups": v_ups},
    )
    row = await db.fetch_one("SELECT * FROM hosts WHERE id = ?", (host_id,))
    all_rows = await fetch_public_hosts(db)
    await request.app.state.ws_hub.broadcast("hosts", all_rows)
    return _row_to_host(row)  # type: ignore[arg-type]


@router.put("/{host_id}", response_model=HostRecord)
async def update_host(host_id: int, payload: HostUpdate, request: Request) -> HostRecord:
    db = request.app.state.db
    existing = await db.fetch_one("SELECT * FROM hosts WHERE id = ?", (host_id,))
    if existing is None:
        raise HTTPException(status_code=404, detail="Host not found")

    try:
        mac = normalize_mac(payload.mac_address)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    if payload.check_method == "tcp" and not payload.check_port:
        raise HTTPException(status_code=422, detail="check_port is required when check_method is 'tcp'")

    secret_box = request.app.state.secret_box
    ssh_target_changed = (
        payload.ip_or_host.strip() != str(existing.get("ip_or_host") or "").strip()
        or int(payload.ssh_port) != int(existing.get("ssh_port") or 22)
        or payload.ssh_username.strip() != str(existing.get("ssh_username") or "").strip()
    )
    if ssh_target_changed:
        # Never carry saved encrypted SSH secrets across a changed IP/hostname, port, or SSH user
        pw_enc = (
            secret_box.encrypt(payload.ssh_password)
            if (payload.ssh_password and payload.ssh_password != SECRET_MASK)
            else ""
        )
        sudo_enc = (
            secret_box.encrypt(payload.ssh_sudo_password)
            if (payload.ssh_sudo_password and payload.ssh_sudo_password != SECRET_MASK)
            else ""
        )
        key_enc = (
            secret_box.encrypt(payload.ssh_private_key)
            if (payload.ssh_private_key and payload.ssh_private_key != SECRET_MASK)
            else ""
        )
        host_key = ""
    else:
        pw_enc = (
            str(existing.get("ssh_password_enc") or "")
            if payload.ssh_password == SECRET_MASK
            else (secret_box.encrypt(payload.ssh_password) if payload.ssh_password else "")
        )
        sudo_enc = (
            str(existing.get("ssh_sudo_password_enc") or "")
            if payload.ssh_sudo_password == SECRET_MASK
            else (secret_box.encrypt(payload.ssh_sudo_password) if payload.ssh_sudo_password else "")
        )
        key_enc = (
            str(existing.get("ssh_private_key_enc") or "")
            if payload.ssh_private_key == SECRET_MASK
            else (secret_box.encrypt(payload.ssh_private_key) if payload.ssh_private_key else "")
        )
        host_key = "" if payload.reset_ssh_host_key else str(existing.get("ssh_host_key") or "")
    v_ups_explicit = bool(payload.virtual_ups_name.strip())
    v_ups = payload.virtual_ups_name.strip() or _slugify_virtual_ups(payload.name, host_id)
    v_ups = await _ensure_non_colliding_virtual_ups(request, db, v_ups, host_id, v_ups_explicit)

    now = utc_now_iso()
    await db.execute(
        """
        UPDATE hosts
        SET name = ?,
            ip_or_host = ?,
            mac_address = ?,
            subnet_broadcast = ?,
            boot_priority = ?,
            stagger_delay_sec = ?,
            check_method = ?,
            check_port = ?,
            boot_timeout_sec = ?,
            retry_interval_sec = ?,
            max_retries = ?,
            always_wake = ?,
            enabled = ?,
            nut_client_enabled = ?,
            nut_client_platform = ?,
            nut_ups_name = ?,
            nut_client_user = ?,
            virtual_ups_name = ?,
            wake_min_battery_charge = ?,
            shutdown_mode = ?,
            shutdown_battery_pct = ?,
            shutdown_ob_delay_sec = ?,
            disconnect_policy = ?,
            disconnect_grace_sec = ?,
            ssh_port = ?,
            ssh_username = ?,
            ssh_password_enc = ?,
            ssh_sudo_password_enc = ?,
            ssh_shutdown_cmd = ?,
            ssh_auth_type = ?,
            ssh_private_key_enc = ?,
            ssh_host_key = ?,
            wol_repeater_node_id = ?,
            updated_at = ?
        WHERE id = ?
        """,
        (
            payload.name.strip(),
            payload.ip_or_host.strip(),
            mac,
            payload.subnet_broadcast,
            payload.boot_priority,
            payload.stagger_delay_sec,
            payload.check_method,
            payload.check_port,
            payload.boot_timeout_sec,
            payload.retry_interval_sec,
            payload.max_retries,
            1 if payload.always_wake else 0,
            1 if payload.enabled else 0,
            1 if payload.nut_client_enabled else 0,
            payload.nut_client_platform,
            payload.nut_ups_name.strip(),
            payload.nut_client_user.strip(),
            v_ups,
            payload.wake_min_battery_charge,
            payload.shutdown_mode,
            payload.shutdown_battery_pct,
            payload.shutdown_ob_delay_sec,
            payload.disconnect_policy,
            payload.disconnect_grace_sec,
            payload.ssh_port,
            payload.ssh_username.strip(),
            pw_enc,
            sudo_enc,
            payload.ssh_shutdown_cmd.strip() or "sudo -S shutdown -h now",
            payload.ssh_auth_type,
            key_enc,
            host_key,
            payload.wol_repeater_node_id,
            now,
            host_id,
        ),
    )
    await request.app.state.event_log.record(
        "hosts",
        "info",
        "host_updated",
        f"Updated managed host '{payload.name}' ({payload.ip_or_host})",
        {"host_id": host_id, "virtual_ups": v_ups},
    )
    row = await db.fetch_one("SELECT * FROM hosts WHERE id = ?", (host_id,))
    all_rows = await fetch_public_hosts(db)
    await request.app.state.ws_hub.broadcast("hosts", all_rows)
    return _row_to_host(row)  # type: ignore[arg-type]


@router.delete("/{host_id}")
async def delete_host(host_id: int, request: Request) -> dict:
    db = request.app.state.db
    existing = await db.fetch_one("SELECT name FROM hosts WHERE id = ?", (host_id,))
    if existing is None:
        raise HTTPException(status_code=404, detail="Host not found")
    await db.execute("DELETE FROM hosts WHERE id = ?", (host_id,))
    await request.app.state.event_log.record(
        "hosts",
        "info",
        "host_deleted",
        f"Deleted managed host '{existing['name']}'",
        {"host_id": host_id},
    )
    all_rows = await fetch_public_hosts(db)
    await request.app.state.ws_hub.broadcast("hosts", all_rows)
    return {"deleted": True, "id": host_id}


@router.get("/ssh-public-key", response_model=SshPublicKeyResponse)
async def get_instance_ssh_public_key(request: Request) -> SshPublicKeyResponse:
    key_store = request.app.state.ssh_key_store
    pub = key_store.get_public_key().replace('"', "").replace("\n", "").replace("\r", "")
    fp = key_store.get_fingerprint()
    lan_ip = detect_local_lan_ip()
    from_clause = f'from="{lan_ip}" ' if lan_ip and not lan_ip.startswith("127.") else ""
    cmd = (
        f"mkdir -p ~/.ssh && chmod 700 ~/.ssh && "
        f"printf '%s\\n' '{from_clause}{pub}' >> ~/.ssh/authorized_keys && "
        f"chmod 600 ~/.ssh/authorized_keys"
    )
    return SshPublicKeyResponse(public_key=pub, fingerprint=fp, install_command=cmd)


@router.post("/arp-lookup", response_model=ArpLookupResponse)
async def arp_lookup(payload: ArpLookupRequest) -> ArpLookupResponse:
    return await resolve_mac_from_arp(payload.ip_or_host)


@router.post("/{host_id}/wol-diagnostic", response_model=WolDiagnosticResponse)
async def wol_diagnostic(host_id: int, request: Request) -> WolDiagnosticResponse:
    db = request.app.state.db
    host = await db.fetch_one("SELECT * FROM hosts WHERE id = ?", (host_id,))
    if host is None:
        raise HTTPException(status_code=404, detail="Host not found")

    mac = str(host["mac_address"])
    subnet_brd = host.get("subnet_broadcast")
    relay_node_id = host.get("wol_repeater_node_id")
    repeater_hub = getattr(request.app.state, "repeater_hub", None)

    if relay_node_id and repeater_hub is not None:
        node_name = repeater_hub.get_node_name(int(relay_node_id))
        try:
            rpc_res = await repeater_hub.send_wol_via_repeater(int(relay_node_id), mac, subnet_brd)
            return WolDiagnosticResponse(
                ok=True,
                mac_address=mac,
                relay_mode="repeater",
                relay_node_name=node_name,
                discovered_interfaces=list(rpc_res.get("interfaces") or []),
                targets_sent=list(rpc_res.get("targets") or []),
            )
        except Exception as exc:
            targets = await asyncio.to_thread(send_wol_packet, mac, subnet_brd)
            ifaces = [
                f"{lip or 'any'} -> {brd}" for lip, brd in await asyncio.to_thread(discover_lan_broadcasts)
            ]
            return WolDiagnosticResponse(
                ok=True,
                mac_address=mac,
                relay_mode="local_fallback",
                relay_node_name=node_name,
                discovered_interfaces=ifaces,
                targets_sent=targets,
                error=f"Repeater '{node_name}' offline/unreachable ({exc}); fell back to local interfaces.",
            )

    targets = await asyncio.to_thread(send_wol_packet, mac, subnet_brd)
    ifaces = [
        f"{lip or 'any'} -> {brd}" for lip, brd in await asyncio.to_thread(discover_lan_broadcasts)
    ]
    return WolDiagnosticResponse(
        ok=True,
        mac_address=mac,
        relay_mode="local",
        discovered_interfaces=ifaces,
        targets_sent=targets,
    )


@router.post("/{host_id}/wake")
async def wake_host_now(
    host_id: int,
    payload: ManualWakeRequest,
    request: Request,
) -> dict:
    orchestrator = request.app.state.orchestrator
    try:
        await orchestrator.manual_wake_host(host_id, track_retries=payload.track_retries)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return {"started": True, "host_id": host_id, "track_retries": payload.track_retries}


@router.post("/{host_id}/test-run", response_model=HostTestRunResponse)
async def test_run_host(
    host_id: int,
    payload: HostTestRunRequest,
    request: Request,
) -> HostTestRunResponse:
    orchestrator = request.app.state.orchestrator
    try:
        res = await orchestrator.test_run_host(host_id, dry_run=payload.dry_run)
        return HostTestRunResponse(**res)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/{host_id}/test-ssh")
async def test_host_ssh(host_id: int, payload: SshTestRequest, request: Request) -> dict:
    db = request.app.state.db
    host = await db.fetch_one("SELECT * FROM hosts WHERE id = ?", (host_id,))
    if host is None:
        raise HTTPException(status_code=404, detail="Host not found")

    secret_box = request.app.state.secret_box
    key_store = getattr(request.app.state, "ssh_key_store", None)
    auth_type = payload.ssh_auth_type or str(host.get("ssh_auth_type") or "password")
    password = (
        secret_box.decrypt(str(host.get("ssh_password_enc") or ""))
        if payload.ssh_password == SECRET_MASK or not payload.ssh_password
        else payload.ssh_password
    )
    private_key_pem = ""
    if auth_type == "key":
        if payload.ssh_private_key and payload.ssh_private_key != SECRET_MASK:
            private_key_pem = payload.ssh_private_key
        elif str(host.get("ssh_private_key_enc") or ""):
            private_key_pem = secret_box.decrypt(str(host.get("ssh_private_key_enc") or ""))
        elif key_store is not None:
            private_key_pem = key_store.get_private_key_pem()
        if not private_key_pem:
            raise HTTPException(status_code=422, detail="SSH private key is not available")
    elif not password:
        raise HTTPException(status_code=422, detail="SSH password is required")

    expected_host_key = "" if payload.reset_ssh_host_key else str(host.get("ssh_host_key") or "")
    ok, detail, observed_key = await test_ssh_connection(
        str(host["ip_or_host"]),
        payload.ssh_port,
        payload.ssh_username.strip(),
        password,
        ssh_auth_type=auth_type,
        private_key_pem=private_key_pem,
        expected_host_key=expected_host_key,
    )
    if ok and observed_key and observed_key != str(host.get("ssh_host_key") or ""):
        await db.execute(
            "UPDATE hosts SET ssh_host_key = ?, updated_at = ? WHERE id = ?",
            (observed_key, utc_now_iso(), host_id),
        )
        all_rows = await fetch_public_hosts(db)
        await request.app.state.ws_hub.broadcast("hosts", all_rows)
    return {"ok": ok, "detail": detail}


@router.post("/{host_id}/deploy-client", response_model=SshDeployResponse)
async def deploy_host_nut_client(
    host_id: int,
    payload: SshDeployRequest,
    request: Request,
) -> SshDeployResponse:
    db = request.app.state.db
    host = await db.fetch_one("SELECT * FROM hosts WHERE id = ?", (host_id,))
    if host is None:
        raise HTTPException(status_code=404, detail="Host not found")

    secret_box = request.app.state.secret_box
    key_store = getattr(request.app.state, "ssh_key_store", None)
    auth_type = payload.ssh_auth_type or str(host.get("ssh_auth_type") or "password")
    ssh_password = (
        secret_box.decrypt(str(host.get("ssh_password_enc") or ""))
        if payload.ssh_password == SECRET_MASK or not payload.ssh_password
        else payload.ssh_password
    )
    sudo_password = (
        secret_box.decrypt(str(host.get("ssh_sudo_password_enc") or ""))
        if payload.ssh_sudo_password == SECRET_MASK
        else payload.ssh_sudo_password
    )
    private_key_pem = ""
    if auth_type == "key":
        if payload.ssh_private_key and payload.ssh_private_key != SECRET_MASK:
            private_key_pem = payload.ssh_private_key
        elif str(host.get("ssh_private_key_enc") or ""):
            private_key_pem = secret_box.decrypt(str(host.get("ssh_private_key_enc") or ""))
        elif key_store is not None:
            private_key_pem = key_store.get_private_key_pem()
        if not private_key_pem:
            raise HTTPException(status_code=422, detail="SSH private key is not available")
    elif not ssh_password:
        raise HTTPException(status_code=422, detail="SSH password is required")

    virtual_ups = _slugify_virtual_ups(host["name"], host_id)
    if str(host.get("virtual_ups_name") or "").strip():
        virtual_ups = str(host["virtual_ups_name"]).strip()

    orch_cfg = await request.app.state.orchestrator.get_config()
    repeater_ip = detect_local_lan_ip()
    repeater_port = int(orch_cfg.repeater_port)
    nut_username = payload.nut_username.strip()
    raw_nut_pw = payload.nut_password.strip()
    nut_password = ""
    found_existing_pw = False
    if raw_nut_pw and raw_nut_pw != SECRET_MASK:
        nut_password = raw_nut_pw
    else:
        acct_row = await db.fetch_one(
            "SELECT password_enc FROM nut_client_accounts WHERE username = ?",
            (nut_username,),
        )
        if acct_row and acct_row.get("password_enc"):
            nut_password = secret_box.decrypt(str(acct_row["password_enc"]))
            found_existing_pw = bool(nut_password)
        if not nut_password:
            nut_mgr = getattr(request.app.state, "nut_manager", None)
            if nut_mgr is not None:
                try:
                    users_parsed, _ = nut_mgr.read_config("upsd.users", mask_secrets=False)
                    for entry in users_parsed.get("users", []):
                        if str(entry.get("username") or "").strip() == nut_username:
                            pw_cand = str(entry.get("password") or "")
                            if pw_cand:
                                nut_password = pw_cand
                                found_existing_pw = True
                                break
                except Exception:
                    pass
    if not nut_password:
        nut_password = secrets.token_urlsafe(16)

    if nut_username and nut_password and not found_existing_pw:
        now_acct = utc_now_iso()
        await db.execute(
            """
            INSERT INTO nut_client_accounts (username, password_enc, role, notes, created_at, updated_at)
            VALUES (?, ?, 'secondary', 'Auto-saved during One-Button SSH deploy', ?, ?)
            ON CONFLICT(username) DO UPDATE SET
                password_enc = excluded.password_enc,
                updated_at = excluded.updated_at
            """,
            (nut_username, secret_box.encrypt(nut_password), now_acct, now_acct),
        )

    expected_host_key = "" if payload.reset_ssh_host_key else str(host.get("ssh_host_key") or "")
    result = await deploy_nut_client_ssh(
        host=str(host["ip_or_host"]),
        port=payload.ssh_port,
        ssh_username=payload.ssh_username.strip(),
        ssh_password=ssh_password,
        sudo_password=sudo_password,
        server_host=repeater_ip,
        nut_port=repeater_port,
        ups_name=virtual_ups,
        nut_username=payload.nut_username.strip(),
        nut_password=nut_password,
        final_delay=payload.final_delay,
        shutdown_cmd=payload.shutdown_cmd,
        ssh_auth_type=auth_type,
        private_key_pem=private_key_pem,
        expected_host_key=expected_host_key,
    )

    now = utc_now_iso()
    new_host_key = result.observed_host_key or expected_host_key
    if payload.save_credentials:
        pw_enc = secret_box.encrypt(ssh_password) if ssh_password else ""
        sudo_enc = secret_box.encrypt(sudo_password) if sudo_password else ""
        key_enc = (
            secret_box.encrypt(payload.ssh_private_key)
            if (auth_type == "key" and payload.ssh_private_key and payload.ssh_private_key != SECRET_MASK)
            else str(host.get("ssh_private_key_enc") or "")
        )
        await db.execute(
            """
            UPDATE hosts
            SET ssh_port = ?, ssh_username = ?, ssh_password_enc = ?, ssh_sudo_password_enc = ?,
                ssh_auth_type = ?, ssh_private_key_enc = ?, ssh_host_key = ?,
                nut_client_enabled = 1, virtual_ups_name = ?, nut_client_user = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                payload.ssh_port,
                payload.ssh_username.strip(),
                pw_enc,
                sudo_enc,
                auth_type,
                key_enc,
                new_host_key,
                virtual_ups,
                payload.nut_username.strip(),
                now,
                host_id,
            ),
        )
    elif result.ok:
        await db.execute(
            """
            UPDATE hosts
            SET nut_client_enabled = 1, virtual_ups_name = ?, nut_client_user = ?, ssh_host_key = ?, updated_at = ?
            WHERE id = ?
            """,
            (virtual_ups, payload.nut_username.strip(), new_host_key, now, host_id),
        )

    nut_conf_txt, upsmon_conf_txt = build_remote_client_files(
        server_host=repeater_ip,
        nut_port=repeater_port,
        ups_name=virtual_ups,
        username=nut_username,
        password=nut_password,
        final_delay=payload.final_delay,
        shutdown_cmd=payload.shutdown_cmd,
    )
    plat_raw = str(host.get("nut_client_platform") or "linux_debian")
    plat = (
        plat_raw
        if plat_raw in ("linux_debian", "linux_rhel", "truenas", "synology", "windows")
        else "linux_debian"
    )
    recorded_cfg = NutClientConfigResponse(
        platform=plat,  # type: ignore[arg-type]
        title=f"SSH Deployed Client — {host['name']}",
        files=[
            GeneratedConfigFile(path="/etc/nut/nut.conf", content=nut_conf_txt),
            GeneratedConfigFile(path="/etc/nut/upsmon.conf", content=upsmon_conf_txt),
        ],
        one_liner=None,
        gui_fields=[],
        notes=[f"SSH target: {payload.ssh_username.strip()}@{host['ip_or_host']}:{payload.ssh_port}"],
    )
    await upsert_client_config_record(
        db,
        secret_box,
        host_id=host_id,
        device_name=str(host["name"]),
        platform=plat,
        server_host=repeater_ip,
        nut_port=repeater_port,
        ups_name=virtual_ups,
        username=nut_username,
        final_delay=payload.final_delay,
        poll_freq=5,
        deadtime=15,
        shutdown_cmd=payload.shutdown_cmd,
        delivery_method="ssh_deploy",
        deploy_status="deployed" if result.ok else "failed",
        config_response=recorded_cfg,
    )

    await request.app.state.event_log.record(
        "hosts",
        "success" if result.ok else "error",
        "ssh_client_deploy",
        (
            f"Deployed nut-client via SSH to '{host['name']}' pointing at {virtual_ups}@{repeater_ip}:{repeater_port}"
            if result.ok
            else f"SSH nut-client deployment failed for '{host['name']}': {result.error}"
        ),
        {"host_id": host_id, "virtual_ups": virtual_ups, "steps": result.steps},
    )
    all_rows = await fetch_public_hosts(db)
    await request.app.state.ws_hub.broadcast("hosts", all_rows)

    return SshDeployResponse(
        ok=result.ok,
        steps=result.steps,
        error=result.error,
        virtual_ups_name=virtual_ups,
        server_host=repeater_ip,
        nut_port=repeater_port,
    )
