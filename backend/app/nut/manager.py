"""Atomic NUT configuration manager with timestamped backup and rollback."""

from __future__ import annotations

import difflib
import os
import re
import shutil
import tempfile
import asyncio
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from app.models.schemas import (
    MigrationCheckItem,
    MigrationFileDiff,
    MigrationPrecheckResponse,
    NutConfigFile,
)
from app.nut.parser import (
    merge_masked_secrets,
    parse_config_file,
    parse_nut_conf,
    parse_ups_conf,
    parse_upsd_conf,
    parse_upsd_users,
    parse_upsmon_conf,
    validate_and_serialize,
)
from app.nut.supervisor import NutSupervisor
from app.services.event_log import EventLogService


class NutConfigApplyError(Exception):
    """Raised when applying a NUT config fails and triggers a rollback."""

    def __init__(self, message: str, stderr: str = "", rolled_back: bool = True) -> None:
        super().__init__(message)
        self.message = message
        self.stderr = stderr
        self.rolled_back = rolled_back


def _apply_nut_permissions(path: Path) -> None:
    """Enforce nut:nut ownership and 0640 mode when running in Linux container."""
    try:
        os.chmod(path, 0o640)
    except OSError:
        pass
    try:
        import grp
        import pwd

        uid = pwd.getpwnam("nut").pw_uid
        gid = grp.getgrnam("nut").gr_gid
        os.chown(path, uid, gid)
    except (ImportError, KeyError, PermissionError, OSError):
        pass


def _atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(target.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        _apply_nut_permissions(tmp_path)
        os.replace(tmp_path, target)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink(missing_ok=True)
        raise


class NutConfigManager:
    """Reads, validates, backs up, writes, and reloads /etc/nut configuration files."""

    def __init__(
        self,
        nut_dir: Path,
        supervisor: NutSupervisor,
        event_log: EventLogService,
        nut_active: bool = True,
    ) -> None:
        self.nut_dir = nut_dir
        self.backup_dir = nut_dir / ".backups"
        self.supervisor = supervisor
        self.event_log = event_log
        self.nut_active = nut_active
        self._save_lock = asyncio.Lock()

    def _file_path(self, filename: NutConfigFile) -> Path:
        return self.nut_dir / filename

    def _read_raw(self, filename: NutConfigFile) -> str:
        path = self._file_path(filename)
        if not path.exists():
            return ""
        return path.read_text(encoding="utf-8", errors="replace")

    def read_config(self, filename: NutConfigFile, mask_secrets: bool = True) -> tuple[dict[str, Any], str]:
        raw = self._read_raw(filename)
        parsed = parse_config_file(filename, raw, mask_secrets=mask_secrets)
        display_raw = validate_and_serialize(filename, parsed) if mask_secrets and raw else raw
        return parsed, display_raw

    def preview_config(self, filename: NutConfigFile, payload: dict[str, Any]) -> str:
        return validate_and_serialize(filename, payload)

    def _create_backup(self, filename: NutConfigFile) -> Path | None:
        src = self._file_path(filename)
        if not src.exists():
            return None
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")
        dest_dir = self.backup_dir / stamp
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest = dest_dir / filename
        shutil.copy2(src, dest)
        return dest

    async def _apply_daemon_reload(self, filename: NutConfigFile) -> tuple[bool, str]:
        nut_conf = parse_nut_conf(self._read_raw("nut.conf"))
        ups_conf = parse_ups_conf(self._read_raw("ups.conf"))
        upsmon_conf = parse_upsmon_conf(self._read_raw("upsmon.conf"), mask_secrets=False)

        has_ups = len(ups_conf.ups_list) > 0
        has_monitors = len(upsmon_conf.monitors) > 0

        if filename == "nut.conf":
            return await self.supervisor.sync_services(nut_conf.mode, has_ups, has_monitors)
        if filename == "ups.conf":
            if nut_conf.mode in ("standalone", "netserver") and has_ups:
                ok_drv, msg_drv = await self.supervisor.restart_service("drivers")
                if not ok_drv:
                    return False, msg_drv
                return await self.supervisor.restart_service("upsd")
            return await self.supervisor.sync_services(nut_conf.mode, has_ups, has_monitors)
        if filename in ("upsd.conf", "upsd.users"):
            if nut_conf.mode in ("standalone", "netserver") and has_ups:
                return await self.supervisor.restart_service("upsd")
            return True, "upsd idle (no active UPS or netclient mode)"
        if filename == "upsmon.conf":
            if nut_conf.mode != "none" and has_monitors:
                return await self.supervisor.restart_service("upsmon")
            await self.supervisor.stop_service("upsmon")
            return True, "upsmon stopped (no MONITOR entries)"
        return True, "No reload needed"

    async def save_config(
        self,
        filename: NutConfigFile,
        payload: dict[str, Any],
        apply_reload: bool = True,
    ) -> tuple[str, bool, str]:
        async with self._save_lock:
            return await self._save_config_locked(filename, payload, apply_reload)

    async def _save_config_locked(
        self,
        filename: NutConfigFile,
        payload: dict[str, Any],
        apply_reload: bool = True,
    ) -> tuple[str, bool, str]:
        existing_raw = self._read_raw(filename)
        merged = merge_masked_secrets(filename, payload, existing_raw)
        serialized = validate_and_serialize(filename, merged)

        backup_path = self._create_backup(filename)
        target_path = self._file_path(filename)
        if filename == "ups.conf" and apply_reload and self.nut_active and existing_raw.strip():
            prev_ups = parse_ups_conf(existing_raw)
            if prev_ups.ups_list:
                # Stop active drivers before overwriting ups.conf so removed/renamed UPSes release ports
                await self.supervisor.stop_service("drivers")
        _atomic_write_text(target_path, serialized)
        masked_parsed = parse_config_file(filename, serialized, mask_secrets=True)
        display_raw = validate_and_serialize(filename, masked_parsed)

        if not self.nut_active:
            await self.event_log.record(
                "nut_config",
                "info",
                "nut_config_saved",
                f"Saved {filename} (NUT inactive — migration mode)",
                {"filename": filename, "nut_active": False},
            )
            return (
                display_raw,
                False,
                f"Saved {filename} (NUT inactive — changes will apply after migration cutover)",
            )

        if not apply_reload:
            await self.event_log.record(
                "nut_config",
                "info",
                "nut_config_saved",
                f"Saved {filename} without daemon reload",
                {"filename": filename},
            )
            return display_raw, False, f"Saved {filename}"

        ok, detail = await self._apply_daemon_reload(filename)
        if not ok:
            rolled_back = False
            if backup_path is not None and backup_path.exists():
                _atomic_write_text(target_path, backup_path.read_text(encoding="utf-8"))
                await self._apply_daemon_reload(filename)
                rolled_back = True
            await self.event_log.record(
                "nut_config",
                "error",
                "nut_config_rollback",
                f"Failed to apply {filename}; rolled back to previous config",
                {"filename": filename, "stderr": detail, "rolled_back": rolled_back},
            )
            raise NutConfigApplyError(
                message=f"NUT daemon failed after saving {filename}; configuration rolled back",
                stderr=detail,
                rolled_back=rolled_back,
            )

        await self.event_log.record(
            "nut_config",
            "success",
            "nut_config_applied",
            f"Saved and applied {filename}",
            {"filename": filename, "detail": detail},
        )
        return display_raw, True, detail

    @staticmethod
    def _redact_raw_nut_text(filename: NutConfigFile, raw_text: str) -> str:
        """Redact passwords and SNMP community/auth secrets in raw NUT config lines before diffing."""
        if not raw_text or filename not in ("ups.conf", "upsd.users", "upsmon.conf"):
            return raw_text
        redacted_lines: list[str] = []
        kv_re = re.compile(
            r"^(\s*(?:password|community|authPassword|privPassword)\s*=\s*)(.+?)\s*$",
            re.IGNORECASE,
        )
        mon_re = re.compile(
            r"^(\s*MONITOR\s+\S+\s+\S+\s+\S+\s+)(\S+)(\s+\S+.*)$",
            re.IGNORECASE,
        )
        for line in raw_text.splitlines():
            stripped = line.lstrip()
            if not stripped or stripped.startswith("#") or stripped.startswith(";"):
                redacted_lines.append(line)
                continue
            m_kv = kv_re.match(line)
            if m_kv:
                redacted_lines.append(f"{m_kv.group(1)}********")
                continue
            m_mon = mon_re.match(line)
            if m_mon:
                redacted_lines.append(f"{m_mon.group(1)}********{m_mon.group(3)}")
                continue
            redacted_lines.append(line)
        return "\n".join(redacted_lines) + ("\n" if raw_text.endswith("\n") else "")

    def get_migration_precheck(
        self, migration_mode: bool, repeater_port: int = 3493
    ) -> MigrationPrecheckResponse:
        """Validate all 5 NUT configs and diff against the latest .host_nut_backup snapshot."""
        files: tuple[NutConfigFile, ...] = (
            "nut.conf",
            "ups.conf",
            "upsd.conf",
            "upsd.users",
            "upsmon.conf",
        )
        host_backup_root = self.nut_dir / ".host_nut_backup"
        latest_backup: Path | None = None
        if host_backup_root.exists():
            dirs = sorted([p for p in host_backup_root.iterdir() if p.is_dir()], reverse=True)
            if dirs:
                latest_backup = dirs[0]

        diffs: list[MigrationFileDiff] = []
        for fn in files:
            cur_txt = self._read_raw(fn)
            orig_txt = ""
            if latest_backup is not None and (latest_backup / fn).exists():
                orig_txt = (latest_backup / fn).read_text(encoding="utf-8", errors="replace")
            elif latest_backup is None:
                orig_txt = cur_txt

            if orig_txt != cur_txt:
                safe_orig = self._redact_raw_nut_text(fn, orig_txt)
                safe_cur = self._redact_raw_nut_text(fn, cur_txt)
                diff_lines = list(
                    difflib.unified_diff(
                        safe_orig.splitlines(),
                        safe_cur.splitlines(),
                        fromfile=f".host_nut_backup/{fn}" if latest_backup else f"baseline/{fn}",
                        tofile=f"data/nut/{fn}",
                        lineterm="",
                    )
                )
                diffs.append(
                    MigrationFileDiff(filename=fn, changed=True, diff="\n".join(diff_lines))
                )
            else:
                diffs.append(MigrationFileDiff(filename=fn, changed=False, diff=""))

        checks: list[MigrationCheckItem] = []
        ready = True

        try:
            nut_cfg = parse_nut_conf(self._read_raw("nut.conf"))
            if nut_cfg.mode in ("netserver", "standalone", "netclient"):
                checks.append(
                    MigrationCheckItem(name="nut.conf MODE", status="pass", detail=f"MODE={nut_cfg.mode}")
                )
            else:
                ready = False
                checks.append(
                    MigrationCheckItem(
                        name="nut.conf MODE",
                        status="warn",
                        detail="MODE=none (set netserver or standalone before cutover)",
                    )
                )
        except Exception as exc:
            ready = False
            checks.append(MigrationCheckItem(name="nut.conf parse", status="fail", detail=str(exc)))

        try:
            ups_cfg = parse_ups_conf(self._read_raw("ups.conf"))
            if ups_cfg.ups_list:
                names = ", ".join(u.name for u in ups_cfg.ups_list)
                checks.append(
                    MigrationCheckItem(
                        name="ups.conf drivers",
                        status="pass",
                        detail=f"{len(ups_cfg.ups_list)} UPS defined ({names})",
                    )
                )
            else:
                checks.append(
                    MigrationCheckItem(
                        name="ups.conf drivers",
                        status="warn",
                        detail="No UPS defined yet (add one or connect to External NUT)",
                    )
                )
        except Exception as exc:
            ready = False
            checks.append(MigrationCheckItem(name="ups.conf parse", status="fail", detail=str(exc)))

        try:
            upsd_cfg = parse_upsd_conf(self._read_raw("upsd.conf"))
            clash = any(int(entry.port) == int(repeater_port) for entry in upsd_cfg.listens)
            if clash:
                checks.append(
                    MigrationCheckItem(
                        name="upsd.conf LISTEN port",
                        status="warn",
                        detail=(
                            f"Contains LISTEN on port {repeater_port} — container entrypoint "
                            "will auto-rewrite it to 127.0.0.1 3494 at cutover."
                        ),
                    )
                )
            else:
                checks.append(
                    MigrationCheckItem(
                        name="upsd.conf LISTEN port",
                        status="pass",
                        detail="No collision with WebNUT Smart Repeater port",
                    )
                )
        except Exception as exc:
            ready = False
            checks.append(MigrationCheckItem(name="upsd.conf parse", status="fail", detail=str(exc)))

        try:
            users_cfg = parse_upsd_users(self._read_raw("upsd.users"), mask_secrets=False)
            if users_cfg.users:
                checks.append(
                    MigrationCheckItem(
                        name="upsd.users accounts",
                        status="pass",
                        detail=f"{len(users_cfg.users)} user account(s) configured",
                    )
                )
            else:
                checks.append(
                    MigrationCheckItem(
                        name="upsd.users accounts",
                        status="warn",
                        detail="No users in upsd.users",
                    )
                )
        except Exception as exc:
            ready = False
            checks.append(MigrationCheckItem(name="upsd.users parse", status="fail", detail=str(exc)))

        try:
            parse_upsmon_conf(self._read_raw("upsmon.conf"), mask_secrets=False)
            checks.append(
                MigrationCheckItem(name="upsmon.conf syntax", status="pass", detail="Parsed cleanly")
            )
        except Exception as exc:
            ready = False
            checks.append(MigrationCheckItem(name="upsmon.conf parse", status="fail", detail=str(exc)))

        return MigrationPrecheckResponse(
            migration_mode=migration_mode,
            backup_timestamp=latest_backup.name if latest_backup else None,
            ready=ready,
            checks=checks,
            diffs=diffs,
        )
