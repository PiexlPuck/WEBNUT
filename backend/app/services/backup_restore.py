"""Backup & Restore (.zip) builder, inspector, and transactional restore engine."""

from __future__ import annotations

from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path, PurePosixPath
import shutil
from typing import Any
import zipfile

from fastapi import HTTPException, Request

from app.config import settings
from app.database import Database
from app.models.schemas import (
    BackupInspectResponse,
    BackupInspectSection,
    BackupOptionsResponse,
    BackupPreset,
    BackupRestoreResponse,
    BackupSectionId,
    BackupSectionInfo,
    NutConfigFile,
)
from app.nut.manager import _atomic_write_text
from app.nut.parser import (
    parse_config_file,
    parse_nut_conf,
    parse_ups_conf,
    parse_upsd_conf,
    parse_upsmon_conf,
)
from app.services.crypto import SecretBox
from app.services.ssh_keys import SshKeyStore
from app.services.version_checker import read_local_version

BACKUP_FORMAT_VERSION = 1
MAX_BACKUP_ZIP_BYTES = 25 * 1024 * 1024  # 25 MB

_NUT_CONFIG_FILES: tuple[NutConfigFile, ...] = (
    "nut.conf",
    "ups.conf",
    "upsd.conf",
    "upsd.users",
    "upsmon.conf",
)

_BACKUP_SECTIONS: tuple[BackupSectionInfo, ...] = (
    BackupSectionInfo(
        id="nut_configs",
        label="NUT Config Files (nut_configs/)",
        description=(
            "Human-readable /etc/nut files (nut.conf, ups.conf, upsd.conf, upsd.users, upsmon.conf) "
            "stored in a viewable nut_configs/ folder inside the ZIP."
        ),
        in_full=True,
        in_nut_only=True,
        in_webnut_only=False,
        contains_secrets=True,
    ),
    BackupSectionInfo(
        id="system_and_orchestrator",
        label="System & Orchestrator Settings",
        description=(
            "Instance name, onboarding state, recovery orchestrator thresholds, and NUT connection mode."
        ),
        in_full=True,
        in_nut_only=False,
        in_webnut_only=True,
        contains_secrets=True,
    ),
    BackupSectionInfo(
        id="hosts_and_clients",
        label="Managed Hosts & NUT Clients",
        description=(
            "All managed hosts (including saved SSH credentials), NUT monitor accounts, and saved client configs."
        ),
        in_full=True,
        in_nut_only=False,
        in_webnut_only=True,
        contains_secrets=True,
    ),
    BackupSectionInfo(
        id="alerts_and_integrations",
        label="Alerts & Integrations",
        description=(
            "Notification providers (Pushover, Discord, Slack, ntfy, webhook), alert rules, and integration settings/API keys."
        ),
        in_full=True,
        in_nut_only=False,
        in_webnut_only=True,
        contains_secrets=True,
    ),
    BackupSectionInfo(
        id="schedules_and_repeaters",
        label="Schedules & Remote Nodes",
        description=(
            "UPS self-test schedules, flow drill schedules, paired remote repeater nodes, and repeater link settings."
        ),
        in_full=True,
        in_nut_only=False,
        in_webnut_only=True,
        contains_secrets=True,
    ),
    BackupSectionInfo(
        id="auth_and_ssh",
        label="Web UI Login & Instance SSH Keypair",
        description=(
            "Optional Web UI login configuration and WebNUT's Ed25519 SSH keypair (re-encrypted on restore)."
        ),
        in_full=True,
        in_nut_only=False,
        in_webnut_only=True,
        contains_secrets=True,
    ),
    BackupSectionInfo(
        id="history_and_logs",
        label="Activity Logs & Test Reports",
        description=(
            "Activity log entries (latest 5,000), UPS self-test reports, and flow drill reports."
        ),
        in_full=True,
        in_nut_only=False,
        in_webnut_only=False,
        contains_secrets=False,
    ),
)

_SECTION_MAP: dict[BackupSectionId, BackupSectionInfo] = {s.id: s for s in _BACKUP_SECTIONS}

_SECTION_TABLES: dict[BackupSectionId, tuple[str, ...]] = {
    "system_and_orchestrator": (
        "onboarding_state",
        "orchestrator_config",
        "nut_connection_config",
    ),
    "hosts_and_clients": (
        "hosts",
        "nut_client_accounts",
        "nut_client_configs",
    ),
    "alerts_and_integrations": (
        "notification_providers",
        "notification_rules",
        "integration_settings",
    ),
    "schedules_and_repeaters": (
        "ups_selftest_schedules",
        "flow_drill_schedules",
        "repeater_nodes",
        "repeater_link_config",
        "satellite_revocations",
    ),
    "auth_and_ssh": ("auth_config",),
    "history_and_logs": (
        "event_logs",
        "ups_selftest_reports",
        "flow_drill_reports",
    ),
}

# Maps (table, column) -> encryption mode: "raw" (encrypt/decrypt) or "prefixed" (encrypt_prefixed/decrypt_or_plain)
_ENCRYPTED_COLUMNS: dict[tuple[str, str], str] = {
    ("hosts", "ssh_password_enc"): "raw",
    ("hosts", "ssh_sudo_password_enc"): "raw",
    ("hosts", "ssh_private_key_enc"): "raw",
    ("nut_client_accounts", "password_enc"): "raw",
    ("nut_client_configs", "config_payload_enc"): "raw",
    ("notification_providers", "config_json"): "prefixed",
    ("integration_settings", "api_key_enc"): "raw",
    ("repeater_link_config", "auth_token_enc"): "raw",
    ("repeater_nodes", "e2ee_keys_enc"): "prefixed",
    ("satellite_revocations", "revoke_key_enc"): "prefixed",
    ("nut_connection_config", "password"): "prefixed",
    ("auth_config", "session_secret"): "prefixed",
}


def get_backup_options() -> BackupOptionsResponse:
    return BackupOptionsResponse(
        sections=list(_BACKUP_SECTIONS),
        full_sections=[s.id for s in _BACKUP_SECTIONS if s.in_full],
        nut_only_sections=[s.id for s in _BACKUP_SECTIONS if s.in_nut_only],
        webnut_only_sections=[s.id for s in _BACKUP_SECTIONS if s.in_webnut_only],
    )


def _resolve_sections(
    preset: BackupPreset,
    custom_sections: list[BackupSectionId] | None,
) -> list[BackupSectionId]:
    if preset == "full":
        return [s.id for s in _BACKUP_SECTIONS if s.in_full]
    if preset == "nut_only":
        return [s.id for s in _BACKUP_SECTIONS if s.in_nut_only]
    if preset == "webnut_only":
        return [s.id for s in _BACKUP_SECTIONS if s.in_webnut_only]
    allowed = {s.id for s in _BACKUP_SECTIONS}
    chosen: list[BackupSectionId] = []
    seen: set[str] = set()
    for sec in custom_sections or []:
        if sec in allowed and sec not in seen:
            chosen.append(sec)
            seen.add(sec)
    if not chosen:
        raise HTTPException(
            status_code=422,
            detail="Select at least one backup section when using the 'custom' preset.",
        )
    return chosen


def _decrypt_row_secrets(table: str, row: dict[str, Any], secret_box: SecretBox | None) -> dict[str, Any]:
    out = dict(row)
    if secret_box is None:
        return out
    for (tbl, col), mode in _ENCRYPTED_COLUMNS.items():
        if tbl == table and col in out and out[col]:
            val = str(out[col])
            out[col] = secret_box.decrypt(val) if mode == "raw" else secret_box.decrypt_or_plain(val)
    return out


def _encrypt_row_secrets(table: str, row: dict[str, Any], secret_box: SecretBox | None) -> dict[str, Any]:
    out = dict(row)
    if secret_box is None:
        return out
    for (tbl, col), mode in _ENCRYPTED_COLUMNS.items():
        if tbl == table and col in out and out[col]:
            val = str(out[col])
            out[col] = secret_box.encrypt(val) if mode == "raw" else secret_box.encrypt_prefixed(val)
    return out


async def _table_exists(db: Database, table: str) -> bool:
    row = await db.fetch_one(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table,),
    )
    return row is not None


async def _get_table_columns(db: Database, table: str) -> list[str]:
    rows = await db.fetch_all(f"PRAGMA table_info({table})")
    return [str(r["name"]) for r in rows]


async def _export_table_rows(
    db: Database,
    table: str,
    secret_box: SecretBox | None,
) -> list[dict[str, Any]]:
    if not await _table_exists(db, table):
        return []
    if table == "event_logs":
        rows = await db.fetch_all("SELECT * FROM event_logs ORDER BY id DESC LIMIT 5000")
        rows.reverse()
    else:
        rows = await db.fetch_all(f"SELECT * FROM {table}")
    return [_decrypt_row_secrets(table, r, secret_box) for r in rows]


def _build_readme_text(
    preset: BackupPreset,
    included: list[BackupSectionId],
    instance_name: str,
    version: str,
    created_at: str,
    nut_files: list[str],
) -> str:
    lines = [
        "WEBNUT Configuration Backup Archive",
        "===================================",
        f"Instance:       {instance_name}",
        f"WebNUT Version: v{version}",
        f"Created At:     {created_at}",
        f"Preset:         {preset}",
        f"Sections:       {', '.join(included)}",
        "",
        "WARNING: This archive contains live credentials (NUT passwords, SNMP secrets,",
        "saved SSH credentials, alert tokens, and/or auth hashes) so it can be fully",
        "restored. Store it privately. Use 'Support Bundle' when sharing logs publicly.",
        "",
        "Contents:",
        "- manifest.json: Backup metadata used by WebNUT Restore.",
    ]
    if "nut_configs" in included:
        file_list = ", ".join(nut_files) if nut_files else "(none found)"
        lines.append(f"- nut_configs/:  Human-readable NUT config files ({file_list}).")
    webnut_secs = [s for s in included if s != "nut_configs"]
    if webnut_secs:
        lines.append(
            "- webnut_config/: Portable JSON snapshots of WebNUT database settings."
        )
        lines.append(
            "                  Secrets are re-encrypted automatically with the target"
        )
        lines.append(
            "                  server's /app/data/.secret.key when restored."
        )
    lines.extend(
        [
            "",
            "How to Restore:",
            "1. Open WebNUT -> Backup & Restore (bottom-left sidebar) -> Restore Backup.",
            "2. Upload this .zip file to inspect its contents and section counts.",
            "3. Choose which sections to restore and confirm.",
            "",
        ]
    )
    return "\n".join(lines)


async def build_backup_zip(
    request: Request,
    preset: BackupPreset = "full",
    custom_sections: list[BackupSectionId] | None = None,
) -> tuple[bytes, str, list[BackupSectionId]]:
    included = _resolve_sections(preset, custom_sections)
    db: Database = request.app.state.db
    secret_box: SecretBox | None = getattr(request.app.state, "secret_box", None)
    ssh_key_store: SshKeyStore | None = getattr(request.app.state, "ssh_key_store", None)
    nut_manager = getattr(request.app.state, "nut_manager", None)
    nut_dir: Path = nut_manager.nut_dir if nut_manager is not None else settings.webnut_nut_dir
    role = str(getattr(request.app.state, "role", settings.webnut_role))
    version = read_local_version(settings.webnut_version_file)
    now = datetime.now(timezone.utc)
    created_at = now.isoformat()
    stamp = now.strftime("%Y%m%dT%H%M%SZ")

    instance_name = "WebNUT"
    if await _table_exists(db, "onboarding_state"):
        row = await db.fetch_one("SELECT instance_name FROM onboarding_state WHERE id = 1")
        if row and row.get("instance_name"):
            instance_name = str(row["instance_name"]).strip() or "WebNUT"

    nut_files_written: list[str] = []
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        if "nut_configs" in included:
            for fn in _NUT_CONFIG_FILES:
                p = nut_dir / fn
                if p.is_file():
                    raw = p.read_text(encoding="utf-8", errors="replace")
                    zf.writestr(f"nut_configs/{fn}", raw)
                    nut_files_written.append(fn)

        for sec_id in included:
            if sec_id == "nut_configs":
                continue
            tables = _SECTION_TABLES.get(sec_id, ())
            payload: dict[str, Any] = {
                "section": sec_id,
                "format_version": BACKUP_FORMAT_VERSION,
                "tables": {},
            }
            for tbl in tables:
                payload["tables"][tbl] = await _export_table_rows(db, tbl, secret_box)

            if sec_id == "auth_and_ssh" and ssh_key_store is not None:
                if (
                    ssh_key_store.encrypted_private_key_path.is_file()
                    and ssh_key_store.public_key_path.is_file()
                ):
                    priv, pub = ssh_key_store.ensure_keypair()
                    if priv and pub:
                        payload["ssh_keypair"] = {
                            "private_key_pem": priv,
                            "public_key": pub,
                        }

            zf.writestr(
                f"webnut_config/{sec_id}.json",
                json.dumps(payload, indent=2),
            )

        manifest = {
            "format_version": BACKUP_FORMAT_VERSION,
            "created_at": created_at,
            "webnut_version": version,
            "instance_name": instance_name,
            "role": role,
            "preset": preset,
            "included_sections": included,
            "nut_files": nut_files_written,
            "portable_secrets": True,
        }
        zf.writestr("manifest.json", json.dumps(manifest, indent=2))
        zf.writestr(
            "README.txt",
            _build_readme_text(
                preset=preset,
                included=included,
                instance_name=instance_name,
                version=version,
                created_at=created_at,
                nut_files=nut_files_written,
            ),
        )

    filename = f"webnut-backup-{preset}-{stamp}.zip"
    return buf.getvalue(), filename, included


def _is_unsafe_zip_member(name: str) -> bool:
    if "\x00" in name:
        return True
    normalized = name.replace("\\", "/")
    if normalized.startswith("/"):
        return True
    if len(normalized) >= 2 and normalized[1] == ":":
        return True
    parts = PurePosixPath(normalized).parts
    if ".." in parts:
        return True
    return False


def _open_and_validate_zip(zip_bytes: bytes) -> zipfile.ZipFile:
    if not zip_bytes:
        raise HTTPException(status_code=400, detail="Uploaded backup ZIP file is empty.")
    if len(zip_bytes) > MAX_BACKUP_ZIP_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"Backup ZIP exceeds maximum allowed size ({MAX_BACKUP_ZIP_BYTES // (1024 * 1024)} MB).",
        )
    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes), mode="r")
    except zipfile.BadZipFile as exc:
        raise HTTPException(status_code=400, detail="Uploaded file is not a valid ZIP archive.") from exc

    total_uncompressed = 0
    max_uncompressed = MAX_BACKUP_ZIP_BYTES * 4
    for info in zf.infolist():
        if _is_unsafe_zip_member(info.filename):
            zf.close()
            raise HTTPException(
                status_code=400,
                detail=f"Backup ZIP contains an unsafe path entry: '{info.filename}'",
            )
        total_uncompressed += max(0, int(info.file_size))
        if total_uncompressed > max_uncompressed:
            zf.close()
            raise HTTPException(
                status_code=413,
                detail="Backup ZIP uncompressed contents exceed maximum allowed size.",
            )
    return zf


def _find_nut_files_in_zip(zf: zipfile.ZipFile) -> dict[NutConfigFile, str]:
    names = set(zf.namelist())
    found: dict[NutConfigFile, str] = {}
    for fn in _NUT_CONFIG_FILES:
        pref = f"nut_configs/{fn}"
        if pref in names:
            found[fn] = pref
        elif fn in names:
            found[fn] = fn
    return found


def _summarize_section(sec_id: BackupSectionId, data: dict[str, Any]) -> tuple[int, str]:
    tables = data.get("tables") if isinstance(data.get("tables"), dict) else {}

    def _cnt(tbl: str) -> int:
        rows = tables.get(tbl)
        return len(rows) if isinstance(rows, list) else 0

    if sec_id == "system_and_orchestrator":
        parts = []
        if _cnt("onboarding_state"):
            parts.append("identity")
        if _cnt("orchestrator_config"):
            parts.append("orchestrator")
        if _cnt("nut_connection_config"):
            parts.append("NUT connection")
        total = _cnt("onboarding_state") + _cnt("orchestrator_config") + _cnt("nut_connection_config")
        return total, ", ".join(parts) or "empty"

    if sec_id == "hosts_and_clients":
        h = _cnt("hosts")
        a = _cnt("nut_client_accounts")
        c = _cnt("nut_client_configs")
        return h + a + c, f"{h} host(s), {a} monitor account(s), {c} saved config(s)"

    if sec_id == "alerts_and_integrations":
        p = _cnt("notification_providers")
        r = _cnt("notification_rules")
        i = _cnt("integration_settings")
        return p + r + i, f"{p} alert provider(s), {r} rule(s), {i} integration config"

    if sec_id == "schedules_and_repeaters":
        st = _cnt("ups_selftest_schedules")
        fd = _cnt("flow_drill_schedules")
        rn = _cnt("repeater_nodes")
        rl = _cnt("repeater_link_config")
        return st + fd + rn + rl, f"{st} self-test(s), {fd} drill schedule(s), {rn} remote node(s)"

    if sec_id == "auth_and_ssh":
        ac = _cnt("auth_config")
        has_key = isinstance(data.get("ssh_keypair"), dict) and bool(
            data["ssh_keypair"].get("private_key_pem")
        )
        parts = []
        if ac:
            parts.append("Web UI auth")
        if has_key:
            parts.append("Ed25519 SSH keypair")
        return ac + (1 if has_key else 0), ", ".join(parts) or "empty"

    if sec_id == "history_and_logs":
        ev = _cnt("event_logs")
        sr = _cnt("ups_selftest_reports")
        fr = _cnt("flow_drill_reports")
        return ev + sr + fr, f"{ev} log(s), {sr} self-test report(s), {fr} drill report(s)"

    total = sum(len(v) for v in tables.values() if isinstance(v, list))
    return total, f"{total} record(s)"


def inspect_backup_zip(zip_bytes: bytes) -> BackupInspectResponse:
    with _open_and_validate_zip(zip_bytes) as zf:
        names = set(zf.namelist())
        warnings: list[str] = []
        manifest: dict[str, Any] = {}
        if "manifest.json" in names:
            try:
                raw_m = json.loads(zf.read("manifest.json").decode("utf-8", errors="replace"))
                if isinstance(raw_m, dict):
                    manifest = raw_m
            except json.JSONDecodeError:
                warnings.append("manifest.json could not be parsed; inspecting archive contents directly.")
        else:
            warnings.append("No manifest.json found; detected raw NUT config files.")

        nut_map = _find_nut_files_in_zip(zf)
        nut_files = [fn for fn in _NUT_CONFIG_FILES if fn in nut_map]

        sections: list[BackupInspectSection] = []
        if nut_files:
            info = _SECTION_MAP["nut_configs"]
            sections.append(
                BackupInspectSection(
                    id="nut_configs",
                    label=info.label,
                    item_count=len(nut_files),
                    summary=f"{len(nut_files)} file(s): {', '.join(nut_files)}",
                    available=True,
                )
            )

        for sec_info in _BACKUP_SECTIONS:
            if sec_info.id == "nut_configs":
                continue
            member = f"webnut_config/{sec_info.id}.json"
            if member not in names:
                continue
            try:
                sec_data = json.loads(zf.read(member).decode("utf-8", errors="replace"))
                if not isinstance(sec_data, dict):
                    raise ValueError("Section JSON is not an object")
                cnt, summary = _summarize_section(sec_info.id, sec_data)
                sections.append(
                    BackupInspectSection(
                        id=sec_info.id,
                        label=sec_info.label,
                        item_count=cnt,
                        summary=summary,
                        available=True,
                    )
                )
            except Exception:
                warnings.append(f"Section '{sec_info.id}' could not be parsed and was skipped.")

        if not sections:
            raise HTTPException(
                status_code=400,
                detail="No recognizable WebNUT backup sections or NUT config files found in this ZIP.",
            )

        return BackupInspectResponse(
            valid=True,
            format_version=int(manifest.get("format_version") or BACKUP_FORMAT_VERSION),
            created_at=str(manifest.get("created_at") or ""),
            webnut_version=str(manifest.get("webnut_version") or ""),
            instance_name=str(manifest.get("instance_name") or ""),
            role=str(manifest.get("role") or ""),
            preset=str(manifest.get("preset") or ("nut_only" if not manifest else "")),
            sections=sections,
            nut_files=nut_files,
            warnings=warnings,
        )


def _snapshot_existing_nut_dir(nut_dir: Path, stamp: str) -> Path | None:
    if not nut_dir.exists():
        return None
    existing = [nut_dir / fn for fn in _NUT_CONFIG_FILES if (nut_dir / fn).is_file()]
    if not existing:
        return None
    dest_dir = nut_dir / ".backups" / f"pre-restore-{stamp}"
    dest_dir.mkdir(parents=True, exist_ok=True)
    for src in existing:
        shutil.copy2(src, dest_dir / src.name)
    return dest_dir


async def _restore_table_rows_in_tx(
    db: Database,
    table: str,
    rows: list[dict[str, Any]],
    secret_box: SecretBox | None,
) -> int:
    # Verify table exists in current schema
    cur = await db.conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        (table,),
    )
    if await cur.fetchone() is None:
        return 0

    col_cur = await db.conn.execute(f"PRAGMA table_info({table})")
    live_cols = [str(r["name"]) for r in await col_cur.fetchall()]
    live_col_set = set(live_cols)

    await db.conn.execute(f"DELETE FROM {table}")

    inserted = 0
    for raw_row in rows:
        if not isinstance(raw_row, dict):
            continue
        row = _encrypt_row_secrets(table, raw_row, secret_box)
        if table == "hosts":
            if "wake_state" in row:
                row["wake_state"] = "IDLE"
            if "wake_attempt" in row:
                row["wake_attempt"] = 0
        cols = [c for c in row.keys() if c in live_col_set]
        if not cols:
            continue
        placeholders = ", ".join("?" for _ in cols)
        col_list = ", ".join(cols)
        values = tuple(row[c] for c in cols)
        await db.conn.execute(
            f"INSERT INTO {table} ({col_list}) VALUES ({placeholders})",
            values,
        )
        inserted += 1
    return inserted


async def restore_backup_zip(
    request: Request,
    zip_bytes: bytes,
    selected_sections: list[BackupSectionId] | None = None,
    reload_nut: bool = True,
) -> BackupRestoreResponse:
    inspected = inspect_backup_zip(zip_bytes)
    available_ids = [s.id for s in inspected.sections if s.available]

    if selected_sections:
        chosen_set = set(selected_sections)
        to_restore = [sid for sid in available_ids if sid in chosen_set]
    else:
        to_restore = list(available_ids)

    if not to_restore:
        raise HTTPException(
            status_code=422,
            detail="None of the requested sections are available in this backup archive.",
        )

    db: Database = request.app.state.db
    secret_box: SecretBox | None = getattr(request.app.state, "secret_box", None)
    ssh_key_store: SshKeyStore | None = getattr(request.app.state, "ssh_key_store", None)
    nut_manager = getattr(request.app.state, "nut_manager", None)
    supervisor = getattr(request.app.state, "supervisor", None)
    nut_dir: Path = nut_manager.nut_dir if nut_manager is not None else settings.webnut_nut_dir
    nut_active = bool(getattr(request.app.state, "nut_active", settings.webnut_nut_active))

    warnings: list[str] = list(inspected.warnings)
    restored_counts: dict[str, int] = {}
    restored_sections: list[BackupSectionId] = []
    nut_reloaded = False
    nut_reload_detail = ""
    auth_changed = False
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")

    with _open_and_validate_zip(zip_bytes) as zf:
        # 1. Pre-validate and restore NUT config files
        if "nut_configs" in to_restore:
            nut_map = _find_nut_files_in_zip(zf)
            parsed_contents: list[tuple[NutConfigFile, str]] = []
            for fn in _NUT_CONFIG_FILES:
                member = nut_map.get(fn)
                if not member:
                    continue
                raw_text = zf.read(member).decode("utf-8", errors="replace")
                try:
                    parse_config_file(fn, raw_text, mask_secrets=False)
                except Exception as exc:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Invalid NUT config syntax in '{member}': {exc}",
                    ) from exc
                parsed_contents.append((fn, raw_text))

            if parsed_contents:
                _snapshot_existing_nut_dir(nut_dir, stamp)
                if supervisor is not None and nut_active and reload_nut:
                    try:
                        await supervisor.stop_service("drivers")
                    except Exception:
                        pass
                for fn, raw_text in parsed_contents:
                    _atomic_write_text(nut_dir / fn, raw_text)
                restored_sections.append("nut_configs")
                restored_counts["nut_configs"] = len(parsed_contents)

                if reload_nut and nut_active and supervisor is not None:
                    try:
                        nut_raw = (nut_dir / "nut.conf").read_text(encoding="utf-8", errors="replace") if (nut_dir / "nut.conf").is_file() else ""
                        ups_raw = (nut_dir / "ups.conf").read_text(encoding="utf-8", errors="replace") if (nut_dir / "ups.conf").is_file() else ""
                        mon_raw = (nut_dir / "upsmon.conf").read_text(encoding="utf-8", errors="replace") if (nut_dir / "upsmon.conf").is_file() else ""
                        nut_cfg = parse_nut_conf(nut_raw)
                        ups_cfg = parse_ups_conf(ups_raw)
                        mon_cfg = parse_upsmon_conf(mon_raw, mask_secrets=False)
                        has_ups = len(ups_cfg.ups_list) > 0
                        has_monitors = len(mon_cfg.monitors) > 0

                        ok_sync, detail_sync = await supervisor.sync_services(
                            nut_cfg.mode, has_ups, has_monitors
                        )
                        if ok_sync and nut_cfg.mode in ("standalone", "netserver") and has_ups:
                            ok_drv, msg_drv = await supervisor.restart_service("drivers")
                            if not ok_drv:
                                ok_sync = False
                                detail_sync = msg_drv
                            else:
                                ok_d, msg_d = await supervisor.restart_service("upsd")
                                if not ok_d:
                                    ok_sync = False
                                    detail_sync = msg_d
                                else:
                                    detail_sync = msg_d
                        nut_reloaded = ok_sync
                        nut_reload_detail = detail_sync
                        if not ok_sync:
                            warnings.append(
                                f"NUT config files were restored, but daemon reload reported an issue: {detail_sync}"
                            )
                    except Exception as exc:
                        nut_reloaded = False
                        nut_reload_detail = str(exc)
                        warnings.append(
                            f"NUT config files were restored, but daemon reload failed: {exc}"
                        )
                elif reload_nut and not nut_active:
                    nut_reload_detail = "NUT is inactive (migration mode); restored files will apply on cutover."

        # 2. Restore WebNUT database sections inside a single transaction
        db_sections = [s for s in to_restore if s != "nut_configs"]
        pending_ssh_keypair: tuple[str, str] | None = None

        if db_sections:
            section_payloads: list[tuple[BackupSectionId, dict[str, Any]]] = []
            for sec_id in db_sections:
                member = f"webnut_config/{sec_id}.json"
                if member not in zf.namelist():
                    continue
                try:
                    data = json.loads(zf.read(member).decode("utf-8", errors="replace"))
                except json.JSONDecodeError as exc:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Corrupt JSON in backup section '{member}': {exc}",
                    ) from exc
                if isinstance(data, dict):
                    section_payloads.append((sec_id, data))

            async with db.lock:
                await db.conn.execute("PRAGMA foreign_keys = OFF;")
                try:
                    await db.conn.execute("BEGIN")
                    for sec_id, data in section_payloads:
                        tables_data = data.get("tables") if isinstance(data.get("tables"), dict) else {}
                        sec_total = 0
                        for tbl in _SECTION_TABLES.get(sec_id, ()):
                            if tbl not in tables_data:
                                continue
                            rows = tables_data.get(tbl)
                            if not isinstance(rows, list):
                                continue
                            cnt = await _restore_table_rows_in_tx(db, tbl, rows, secret_box)
                            sec_total += cnt
                            if sec_id == "auth_and_ssh" and tbl == "auth_config" and cnt > 0:
                                auth_changed = True
                        if sec_id == "auth_and_ssh" and isinstance(data.get("ssh_keypair"), dict):
                            priv = str(data["ssh_keypair"].get("private_key_pem") or "").strip()
                            pub = str(data["ssh_keypair"].get("public_key") or "").strip()
                            if priv and pub:
                                pending_ssh_keypair = (priv, pub)
                                sec_total += 1
                        restored_sections.append(sec_id)
                        restored_counts[sec_id] = sec_total
                    await db.conn.commit()
                except Exception:
                    await db.conn.rollback()
                    raise
                finally:
                    await db.conn.execute("PRAGMA foreign_keys = ON;")

        # 3. Restore SSH keypair files on disk (re-encrypted with target SecretBox)
        if pending_ssh_keypair is not None and ssh_key_store is not None:
            priv_str, pub_str = pending_ssh_keypair
            ssh_key_store.data_dir.mkdir(parents=True, exist_ok=True)
            enc_blob = (
                secret_box.encrypt_prefixed(priv_str)
                if secret_box is not None
                else priv_str
            )
            ssh_key_store.encrypted_private_key_path.write_text(enc_blob + "\n", encoding="utf-8")
            ssh_key_store.public_key_path.write_text(pub_str + "\n", encoding="utf-8")
            try:
                os.chmod(ssh_key_store.encrypted_private_key_path, 0o600)
                os.chmod(ssh_key_store.public_key_path, 0o644)
            except OSError:
                pass

    # 4. Refresh live nut_client connection settings if system_and_orchestrator changed
    if "system_and_orchestrator" in restored_sections:
        nut_client = getattr(request.app.state, "nut_client", None)
        if nut_client is not None and hasattr(nut_client, "configure"):
            conn_row = await db.fetch_one("SELECT * FROM nut_connection_config WHERE id = 1")
            if conn_row and conn_row.get("mode") == "external":
                nut_client.configure(str(conn_row["host"]), int(conn_row["port"]))
            else:
                upsd_p = nut_dir / "upsd.conf"
                target_port = settings.webnut_internal_nut_port
                if upsd_p.is_file():
                    upsd_cfg = parse_upsd_conf(upsd_p.read_text(encoding="utf-8", errors="replace"))
                    if upsd_cfg.listens:
                        target_port = int(upsd_cfg.listens[0].port)
                nut_client.configure(settings.nut_host, target_port)

    # 5. Refresh live in-memory RepeaterHub & Orchestrator caches and broadcast updates
    repeater_hub = getattr(request.app.state, "repeater_hub", None)
    orchestrator = getattr(request.app.state, "orchestrator", None)
    ws_hub = getattr(request.app.state, "ws_hub", None)
    if repeater_hub is not None and "schedules_and_repeaters" in restored_sections:
        await repeater_hub.refresh_cache()
        if ws_hub is not None:
            nodes = await repeater_hub.list_nodes()
            await ws_hub.broadcast("repeaters", [n.model_dump() for n in nodes])
    if orchestrator is not None:
        if "hosts_and_clients" in restored_sections or "system_and_orchestrator" in restored_sections:
            try:
                await orchestrator.sync_repeater_now()
            except Exception:
                pass
        if "schedules_and_repeaters" in restored_sections:
            try:
                await orchestrator.refresh_from_repeaters()
            except Exception:
                pass
    if ws_hub is not None and "hosts_and_clients" in restored_sections:
        from app.database import fetch_public_hosts

        await ws_hub.broadcast("hosts", await fetch_public_hosts(db))

    # 6. Record audit event
    event_log = getattr(request.app.state, "event_log", None)
    if event_log is not None:
        await event_log.record(
            "system",
            "warning" if warnings else "success",
            "backup_restored",
            f"Restored backup sections: {', '.join(restored_sections)}",
            {
                "restored_sections": restored_sections,
                "restored_counts": restored_counts,
                "nut_reloaded": nut_reloaded,
                "warnings": warnings,
            },
        )

    return BackupRestoreResponse(
        ok=True,
        restored_sections=restored_sections,
        restored_counts=restored_counts,
        nut_reloaded=nut_reloaded,
        nut_reload_detail=nut_reload_detail,
        warnings=warnings,
        auth_changed=auth_changed,
    )
