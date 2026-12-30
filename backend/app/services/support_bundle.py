"""Diagnostic Support Bundle (ZIP) builder with Simple, Full System, and Custom section presets."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import io
import json
import os
import platform
from pathlib import Path
import re
import shutil
import stat
import tempfile
from typing import Any
from urllib.parse import urlsplit, urlunsplit
import zipfile

from fastapi import Request

from app.config import settings
from app.database import Database, fetch_public_hosts
from app.models.schemas import (
    NutConfigFile,
    SupportBundleOptionsResponse,
    SupportBundlePreset,
    SupportBundleSectionId,
    SupportBundleSectionInfo,
)
from app.nut.manager import NutConfigManager
from app.services.version_checker import read_local_version

_NUT_CONFIG_FILES: tuple[NutConfigFile, ...] = (
    "nut.conf",
    "ups.conf",
    "upsd.conf",
    "upsd.users",
    "upsmon.conf",
)

_SENSITIVE_KEY_RE = re.compile(
    r"(_enc$|password|secret|token|api_key|user_key|private_key|salt|hash)",
    re.IGNORECASE,
)
_URL_KEY_RE = re.compile(r"(url|webhook)", re.IGNORECASE)
_ENV_ALLOW_PREFIXES = ("WEBNUT_", "TZ", "WEB_PORT", "NUT_PORT")

SUPPORT_SECTIONS: tuple[SupportBundleSectionInfo, ...] = (
    SupportBundleSectionInfo(
        id="system_summary",
        label="System, Telemetry & Daemon Summary",
        description="WebNUT version, role, migration state, NUT daemon statuses, orchestrator state, and live UPS telemetry.",
        in_simple=True,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="nut_configs",
        label="Active NUT Config Files (/etc/nut)",
        description="Sanitized nut.conf, ups.conf, upsd.conf, upsd.users, and upsmon.conf (all passwords & SNMP secrets redacted).",
        in_simple=True,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="usb_hardware_diag",
        label="USB, Serial & Driver Diagnostics",
        description="Live /dev/bus/usb tree & permissions, lsusb, serial TTY symlinks, nut-scanner output, /run/nut PIDs, and container capabilities.",
        in_simple=True,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="event_logs",
        label="Activity & Error Logs",
        description="Recent WebNUT activity log entries (last 200 in Simple mode, up to 2,000 in Full System mode).",
        in_simple=True,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="connected_clients",
        label="WebNUT NUT Server & Connected Clients",
        description="Port 3493 virtual/mirrored UPS stream counts and currently connected LAN NUT clients.",
        in_simple=False,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="database_config",
        label="Sanitized Database Configuration",
        description="Managed Hosts, recovery policies, Remote Nodes, schedules, drill/self-test reports, alerts, and integration flags (all secrets redacted).",
        in_simple=False,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="network_and_processes",
        label="Network, Ports, Supervisor & Environment",
        description="Container OS info, non-secret WEBNUT_* env vars, ip addr/route, listening ports, disk usage, and supervisord status.",
        in_simple=False,
        in_full=True,
    ),
    SupportBundleSectionInfo(
        id="nut_backups",
        label="NUT Config Backups & Migration Baseline",
        description="Recent /etc/nut/.backups snapshots and pre-migration .host_nut_backup files (all secrets redacted).",
        in_simple=False,
        in_full=True,
    ),
)

SIMPLE_SECTION_IDS: list[SupportBundleSectionId] = [
    s.id for s in SUPPORT_SECTIONS if s.in_simple
]
FULL_SECTION_IDS: list[SupportBundleSectionId] = [
    s.id for s in SUPPORT_SECTIONS if s.in_full
]
VALID_SECTION_SET: set[SupportBundleSectionId] = {s.id for s in SUPPORT_SECTIONS}


def get_support_bundle_options() -> SupportBundleOptionsResponse:
    return SupportBundleOptionsResponse(
        sections=list(SUPPORT_SECTIONS),
        simple_sections=list(SIMPLE_SECTION_IDS),
        full_sections=list(FULL_SECTION_IDS),
    )


def resolve_requested_sections(
    preset: SupportBundlePreset,
    custom_sections: list[SupportBundleSectionId] | None,
) -> list[SupportBundleSectionId]:
    if preset == "simple":
        return list(SIMPLE_SECTION_IDS)
    if preset == "full":
        return list(FULL_SECTION_IDS)
    ordered: list[SupportBundleSectionId] = []
    chosen = set(custom_sections or [])
    for s in SUPPORT_SECTIONS:
        if s.id in chosen:
            ordered.append(s.id)
    return ordered or list(SIMPLE_SECTION_IDS)


def _redact_url(raw_url: str) -> str:
    val = raw_url.strip()
    if not val:
        return ""
    try:
        parts = urlsplit(val)
        if not parts.scheme or not parts.netloc:
            return "[REDACTED_URL]"
        host = parts.hostname or ""
        port = f":{parts.port}" if parts.port else ""
        netloc = f"{host}{port}"
        path_segs = [seg for seg in parts.path.split("/") if seg]
        if len(path_segs) >= 2:
            safe_path = "/" + "/".join(path_segs[:-1] + ["[REDACTED]"])
        elif path_segs:
            safe_path = "/[REDACTED]"
        else:
            safe_path = ""
        safe_query = "REDACTED" if parts.query else ""
        return urlunsplit((parts.scheme, netloc, safe_path, safe_query, ""))
    except Exception:
        return "[REDACTED_URL]"


def sanitize_data(obj: Any, parent_key: str = "") -> Any:
    """Recursively redact any secret/password/token/hash/encrypted fields in dicts & JSON strings."""
    if isinstance(obj, dict):
        out: dict[str, Any] = {}
        for k, v in obj.items():
            k_str = str(k)
            if _SENSITIVE_KEY_RE.search(k_str):
                if v is None or v == "":
                    out[k_str] = ""
                elif isinstance(v, bool):
                    out[k_str] = v
                else:
                    out[k_str] = "[REDACTED]"
            elif _URL_KEY_RE.search(k_str) and isinstance(v, str) and k_str not in (
                "ui_url",
                "main_url",
                "public_url",
                "release_url",
            ):
                out[k_str] = _redact_url(v)
            elif k_str.endswith("_json") and isinstance(v, str):
                try:
                    parsed = json.loads(v)
                    out[k_str] = sanitize_data(parsed, parent_key=k_str)
                except Exception:
                    out[k_str] = v
            else:
                out[k_str] = sanitize_data(v, parent_key=k_str)
        return out
    if isinstance(obj, list):
        return [sanitize_data(item, parent_key=parent_key) for item in obj]
    return obj


def redact_nut_text(filename: str, raw_text: str) -> str:
    base_name = Path(filename).name
    if base_name in ("ups.conf", "upsd.users", "upsmon.conf"):
        return NutConfigManager._redact_raw_nut_text(base_name, raw_text)  # type: ignore[arg-type]
    return raw_text


async def _run_diag_cmd(*args: str, timeout: float = 5.0) -> str:
    exe = shutil.which(args[0])
    if exe is None:
        return f"[{args[0]} not installed]"
    out_f = tempfile.TemporaryFile()
    err_f = tempfile.TemporaryFile()
    try:
        proc = await asyncio.create_subprocess_exec(
            exe,
            *args[1:],
            stdout=out_f,
            stderr=err_f,
        )
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            return f"[{' '.join(args)} timed out after {timeout:.0f}s]"
        out_f.seek(0)
        err_f.seek(0)
        stdout = out_f.read().decode("utf-8", errors="replace").strip()
        stderr = err_f.read().decode("utf-8", errors="replace").strip()
        combined = "\n".join(part for part in (stdout, stderr) if part)
        return combined or f"[exit {proc.returncode}, no output]"
    except Exception as exc:
        return f"[error running {' '.join(args)}: {exc}]"
    finally:
        out_f.close()
        err_f.close()


def _format_dir_listing(root: Path, recursive_one_level: bool = False) -> str:
    if not root.exists():
        return f"{root}: [does not exist]"
    lines: list[str] = []
    try:
        entries = sorted(root.iterdir())
    except OSError as exc:
        return f"{root}: [cannot list: {exc}]"
    if not entries:
        return f"{root}: [empty]"
    for item in entries:
        try:
            st = item.lstat()
            mode = oct(st.st_mode)
            rw = "rw" if os.access(item, os.R_OK | os.W_OK) else ("r-" if os.access(item, os.R_OK) else "--")
            lines.append(f"  {item}  mode={mode} uid={st.st_uid} gid={st.st_gid} access={rw}")
            if recursive_one_level and item.is_dir():
                for child in sorted(item.iterdir()):
                    cst = child.lstat()
                    cmode = oct(cst.st_mode)
                    crw = (
                        "rw"
                        if os.access(child, os.R_OK | os.W_OK)
                        else ("r-" if os.access(child, os.R_OK) else "--")
                    )
                    extra = ""
                    if stat.S_ISCHR(cst.st_mode):
                        extra = f" {_probe_chr_open(child)}"
                    lines.append(
                        f"    {child}  mode={cmode} uid={cst.st_uid} gid={cst.st_gid} access={crw}{extra}"
                    )
        except OSError as exc:
            lines.append(f"  {item}: [stat error: {exc}]")
    return "\n".join(lines)


def _probe_chr_open(path: Path) -> str:
    nonblock = getattr(os, "O_NONBLOCK", 0)
    results: list[str] = []
    for label, flags in (("open_ro", os.O_RDONLY | nonblock), ("open_rw", os.O_RDWR | nonblock)):
        try:
            fd = os.open(path, flags)
            os.close(fd)
            results.append(f"{label}=ok")
        except OSError as exc:
            err_name = exc.strerror or str(exc)
            results.append(f"{label}=errno_{exc.errno}({err_name})")
    return " ".join(results)


def _read_proc_capabilities() -> str:
    status_path = Path("/proc/self/status")
    if not status_path.is_file():
        return "[/proc/self/status unavailable]"
    keep: list[str] = []
    try:
        for line in status_path.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith(("Uid:", "Gid:", "Groups:", "CapInh:", "CapPrm:", "CapEff:", "CapBnd:", "NoNewPrivs:")):
                keep.append(line)
    except OSError as exc:
        return f"[error reading /proc/self/status: {exc}]"
    for map_name in ("uid_map", "gid_map"):
        mp = Path(f"/proc/self/{map_name}")
        if mp.is_file():
            try:
                raw_map = " | ".join(
                    " ".join(ln.split())
                    for ln in mp.read_text(encoding="utf-8", errors="replace").splitlines()
                    if ln.strip()
                )
                keep.append(f"{map_name}: {raw_map or '[empty]'}")
            except OSError as exc:
                keep.append(f"{map_name}: [error: {exc}]")
    return "\n".join(keep) if keep else "[no capability fields]"


async def _collect_usb_hardware_diag(nut_dir: Path) -> str:
    sections: list[str] = []
    sections.append("=== Process Identity & Capabilities ===")
    sections.append(_read_proc_capabilities())

    sections.append("\n=== /sys/bus/usb/devices ===")
    sections.append(_format_dir_listing(Path("/sys/bus/usb/devices")))

    sections.append("\n=== /dev/bus/usb Tree & Access ===")
    sections.append(_format_dir_listing(Path("/dev/bus/usb"), recursive_one_level=True))

    sections.append("\n=== Serial & Custom Udev UPS Devices (/dev) ===")
    serial_lines: list[str] = []
    dev_root = Path("/dev")
    if dev_root.exists():
        for pattern in ("ttyUSB*", "ttyACM*", "webnut-ups-*"):
            for p in sorted(dev_root.glob(pattern)):
                try:
                    target = p.resolve()
                    rw = "rw" if os.access(p, os.R_OK | os.W_OK) else "no-rw"
                    serial_lines.append(f"  {p} -> {target} ({rw})")
                except OSError as exc:
                    serial_lines.append(f"  {p} [error: {exc}]")
    sections.append("\n".join(serial_lines) if serial_lines else "  [no ttyUSB/ttyACM/webnut-ups devices]")

    sections.append("\n=== /run/nut & /var/run/nut PID / Socket State ===")
    sections.append(_format_dir_listing(Path("/run/nut")))
    sections.append(_format_dir_listing(Path("/var/run/nut")))

    sections.append("\n=== /etc/nut Permissions ===")
    sections.append(_format_dir_listing(nut_dir))

    lsusb_out, nutscan_out = await asyncio.gather(
        _run_diag_cmd("lsusb"),
        _run_diag_cmd("nut-scanner", "-U", timeout=8.0),
    )
    sections.append("\n=== lsusb ===")
    sections.append(lsusb_out)

    sections.append("\n=== nut-scanner -U ===")
    sections.append(nutscan_out)

    return "\n".join(sections) + "\n"


async def _collect_network_and_processes(supervisor_conf: Path) -> str:
    sections: list[str] = []
    sections.append("=== Platform & Runtime ===")
    sections.append(f"platform: {platform.platform()}")
    sections.append(f"python: {platform.python_version()}")
    sections.append(f"machine: {platform.machine()}")

    sections.append("\n=== Sanitized Environment Variables ===")
    env_lines: list[str] = []
    for k in sorted(os.environ.keys()):
        if k.startswith(_ENV_ALLOW_PREFIXES) or k in ("TZ", "WEB_PORT", "NUT_PORT"):
            val = os.environ.get(k, "")
            if _SENSITIVE_KEY_RE.search(k):
                env_lines.append(f"{k}=[REDACTED]" if val else f"{k}=")
            else:
                env_lines.append(f"{k}={val}")
    sections.append("\n".join(env_lines) if env_lines else "[none]")

    sup_cmd = (
        ("supervisorctl", "-c", str(supervisor_conf), "status")
        if supervisor_conf.is_file()
        else ("supervisorctl", "status")
    )
    ip_addr, ip_route, ss_out, df_out, sup_out = await asyncio.gather(
        _run_diag_cmd("ip", "addr"),
        _run_diag_cmd("ip", "route"),
        _run_diag_cmd("ss", "-ltnp"),
        _run_diag_cmd("df", "-h"),
        _run_diag_cmd(*sup_cmd),
    )

    sections.append("\n=== supervisorctl status ===")
    sections.append(sup_out)

    if supervisor_conf.is_file():
        sections.append(f"\n=== {supervisor_conf} ===")
        try:
            sections.append(supervisor_conf.read_text(encoding="utf-8", errors="replace"))
        except OSError as exc:
            sections.append(f"[cannot read {supervisor_conf}: {exc}]")

    sections.append("\n=== Listening TCP Sockets (ss -ltnp) ===")
    sections.append(ss_out)

    sections.append("\n=== Network Interfaces (ip addr) ===")
    sections.append(ip_addr)

    sections.append("\n=== Routing Table (ip route) ===")
    sections.append(ip_route)

    sections.append("\n=== Disk Usage (df -h) ===")
    sections.append(df_out)

    return "\n".join(sections) + "\n"


async def _collect_database_snapshot(db: Database) -> dict[str, Any]:
    snapshot: dict[str, Any] = {}
    snapshot["hosts"] = sanitize_data(await fetch_public_hosts(db))

    simple_tables = (
        "orchestrator_config",
        "orchestrator_state",
        "nut_connection_config",
        "notification_providers",
        "notification_rules",
        "integration_settings",
        "ups_selftest_schedules",
        "ups_selftest_reports",
        "repeater_nodes",
        "repeater_join_tokens",
        "repeater_link_config",
        "satellite_revocations",
        "flow_drill_schedules",
        "flow_drill_reports",
        "onboarding_state",
        "app_update_state",
        "discovered_ips",
        "auth_config",
        "schema_migrations",
    )
    for tbl in simple_tables:
        try:
            rows = await db.fetch_all(f"SELECT * FROM {tbl}")
            snapshot[tbl] = sanitize_data(rows)
        except Exception as exc:
            snapshot[tbl] = {"error": str(exc)}

    # Account & client config summaries (explicitly omit encrypted blobs)
    try:
        accts = await db.fetch_all(
            "SELECT username, role, notes, created_at, updated_at FROM nut_client_accounts ORDER BY username"
        )
        snapshot["nut_client_accounts"] = sanitize_data(accts)
    except Exception:
        snapshot["nut_client_accounts"] = []

    try:
        cfgs = await db.fetch_all(
            """
            SELECT id, host_id, device_name, platform, server_host, nut_port,
                   ups_name, username, final_delay, poll_freq, deadtime,
                   shutdown_cmd, delivery_method, created_at, updated_at
            FROM nut_client_configs
            ORDER BY id DESC
            """
        )
        snapshot["nut_client_configs"] = sanitize_data(cfgs)
    except Exception:
        snapshot["nut_client_configs"] = []

    return snapshot


async def build_support_bundle_zip(
    request: Request,
    preset: SupportBundlePreset = "simple",
    custom_sections: list[SupportBundleSectionId] | None = None,
) -> tuple[bytes, str, list[SupportBundleSectionId]]:
    """Collect requested diagnostic sections, redact secrets, and return (zip_bytes, filename, sections)."""
    included = resolve_requested_sections(preset, custom_sections)
    included_set = set(included)

    now_dt = datetime.now(timezone.utc)
    stamp = now_dt.strftime("%Y%m%dT%H%M%SZ")
    version = read_local_version(settings.webnut_version_file)
    role = getattr(request.app.state, "role", settings.webnut_role)
    nut_active = bool(getattr(request.app.state, "nut_active", settings.webnut_nut_active))

    db: Database | None = getattr(request.app.state, "db", None)
    nut_manager: NutConfigManager | None = getattr(request.app.state, "nut_manager", None)
    supervisor = getattr(request.app.state, "supervisor", None)
    orchestrator = getattr(request.app.state, "orchestrator", None)
    repeater = getattr(request.app.state, "repeater", None)
    repeater_hub = getattr(request.app.state, "repeater_hub", None)
    repeater_agent = getattr(request.app.state, "repeater_agent", None)
    host_monitor = getattr(request.app.state, "host_monitor", None)

    nut_dir = nut_manager.nut_dir if nut_manager is not None else settings.webnut_nut_dir
    supervisor_conf = (
        supervisor.supervisor_conf if supervisor is not None else settings.webnut_supervisor_conf
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        manifest = {
            "generated_at": now_dt.isoformat(),
            "webnut_version": version,
            "role": role,
            "nut_active": nut_active,
            "preset": preset,
            "included_sections": included,
            "secrets_redacted": True,
            "redaction_note": (
                "All NUT passwords, SNMP communities/keys, SSH passwords/private keys, "
                "notification tokens, API keys, and Web UI password hashes are automatically redacted."
            ),
        }
        zf.writestr("manifest.json", json.dumps(manifest, indent=2))

        if "system_summary" in included_set:
            external_mode = False
            instance_name = "WebNUT"
            if db is not None:
                conn_row = await db.fetch_one("SELECT mode FROM nut_connection_config WHERE id = 1")
                external_mode = bool(conn_row and conn_row.get("mode") == "external")
                ob_row = await db.fetch_one("SELECT instance_name FROM onboarding_state WHERE id = 1")
                if ob_row and ob_row.get("instance_name"):
                    instance_name = str(ob_row["instance_name"])

            services_data: list[dict[str, Any]] = []
            if supervisor is not None:
                try:
                    svcs = await supervisor.get_services_status(
                        external_mode=external_mode, nut_active=nut_active
                    )
                    services_data = [s.model_dump() for s in svcs]
                except Exception as exc:
                    services_data = [{"error": str(exc)}]

            orch_state: dict[str, Any] | None = None
            telemetry: Any = None
            if orchestrator is not None:
                telemetry = orchestrator.latest_telemetry
                try:
                    st = await orchestrator.get_state()
                    orch_state = st.model_dump()
                except Exception as exc:
                    orch_state = {"error": str(exc)}
            elif repeater_agent is not None:
                telemetry = repeater_agent.latest_telemetry

            summary = {
                "generated_at": now_dt.isoformat(),
                "instance_name": instance_name,
                "version": version,
                "role": role,
                "nut_active": nut_active,
                "external_nut_mode": external_mode,
                "web_port": settings.web_port,
                "nut_port": settings.nut_port,
                "internal_nut_port": settings.webnut_internal_nut_port,
                "orchestrator_running": bool(
                    orchestrator and orchestrator._poll_task and not orchestrator._poll_task.done()
                ),
                "orchestrator_last_poll_at": getattr(orchestrator, "last_poll_at", None),
                "host_monitor_running": bool(
                    host_monitor and host_monitor._task and not host_monitor._task.done()
                ),
                "services": services_data,
                "orchestrator_state": orch_state,
                "telemetry": sanitize_data(telemetry),
            }
            zf.writestr("summary.json", json.dumps(summary, indent=2))

        if "nut_configs" in included_set:
            for cfg_name in _NUT_CONFIG_FILES:
                cfg_path = nut_dir / cfg_name
                if cfg_path.is_file():
                    raw = cfg_path.read_text(encoding="utf-8", errors="replace")
                    zf.writestr(f"nut_configs/{cfg_name}", redact_nut_text(cfg_name, raw))
                else:
                    zf.writestr(f"nut_configs/{cfg_name}.missing.txt", f"{cfg_path} does not exist.\n")

            if nut_manager is not None:
                try:
                    precheck = nut_manager.get_migration_precheck(
                        migration_mode=not nut_active,
                        repeater_port=settings.nut_port,
                    )
                    zf.writestr(
                        "nut_configs/migration_precheck.json",
                        json.dumps(precheck.model_dump(), indent=2),
                    )
                except Exception:
                    pass

        if "usb_hardware_diag" in included_set:
            hw_report = await _collect_usb_hardware_diag(nut_dir)
            zf.writestr("hardware/usb_and_drivers.txt", hw_report)

        if "event_logs" in included_set and db is not None:
            limit = 2000 if (preset == "full" or "database_config" in included_set) else 200
            rows = await db.fetch_all(
                "SELECT * FROM event_logs ORDER BY id DESC LIMIT ?",
                (limit,),
            )
            zf.writestr(
                "events/activity_logs.json",
                json.dumps(sanitize_data(rows), indent=2),
            )

        if "connected_clients" in included_set:
            clients_payload: dict[str, Any] = {
                "repeater_server": None,
                "connected_clients": [],
                "repeater_nodes": [],
            }
            if repeater is not None:
                clients_payload["repeater_server"] = {
                    "running": repeater.running,
                    "port": repeater.port,
                    "error": repeater.error,
                }
                try:
                    clients_payload["connected_clients"] = repeater.get_connected_clients()
                except Exception:
                    pass
            if repeater_hub is not None:
                try:
                    nodes = await repeater_hub.list_nodes()
                    clients_payload["repeater_nodes"] = [
                        sanitize_data(n.model_dump()) for n in nodes
                    ]
                except Exception:
                    pass
            zf.writestr(
                "clients/connected_clients.json",
                json.dumps(clients_payload, indent=2),
            )

        if "database_config" in included_set and db is not None:
            db_snap = await _collect_database_snapshot(db)
            zf.writestr("database/config_snapshot.json", json.dumps(db_snap, indent=2))

        if "network_and_processes" in included_set:
            net_report = await _collect_network_and_processes(supervisor_conf)
            zf.writestr("system/environment_and_network.txt", net_report)

        if "nut_backups" in included_set:
            for folder_label, bdir in (
                ("backups", nut_dir / ".backups"),
                ("host_nut_backup", nut_dir / ".host_nut_backup"),
            ):
                if not bdir.is_dir():
                    continue
                stamps = sorted([p for p in bdir.iterdir() if p.is_dir()], reverse=True)[:3]
                for sdir in stamps:
                    for item in sorted(sdir.iterdir()):
                        if item.is_file() and item.stat().st_size <= 256_000:
                            raw = item.read_text(encoding="utf-8", errors="replace")
                            zf.writestr(
                                f"nut_backups/{folder_label}/{sdir.name}/{item.name}",
                                redact_nut_text(item.name, raw),
                            )

    filename = f"webnut-support-{preset}-{stamp}.zip"
    return buf.getvalue(), filename, included
