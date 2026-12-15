"""Tests for USB driver passthrough hints and Support Diagnostic Bundle (ZIP) generation."""

from __future__ import annotations

import io
import json
from pathlib import Path
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.api.system import router as system_router
from app.nut.manager import NutConfigManager
from app.nut.supervisor import NutSupervisor


def test_usb_driver_failure_appends_passthrough_hint(tmp_path: Path) -> None:
    empty_usb = tmp_path / "empty_usb"
    sup_empty = NutSupervisor(usb_bus_root=empty_usb)

    err = "libusb1: Could not open any HID devices: no USB buses found\nDriver failed to start (exit status=1)"
    hinted = sup_empty._append_usb_driver_hint(err)
    assert "[USB Passthrough Hint]" in hinted
    assert "no accessible USB device nodes" in hinted
    assert "c 189:* rwm" in hinted

    populated_usb = tmp_path / "bus_usb"
    bus1 = populated_usb / "001"
    bus1.mkdir(parents=True)
    dev_node = bus1 / "004"
    dev_node.write_bytes(b"")
    dev_node.chmod(0o664)
    sup_pop = NutSupervisor(usb_bus_root=populated_usb)
    hinted_pop = sup_pop._append_usb_driver_hint("No matching HID UPS found")
    assert "Container sees 1 node(s) in /dev/bus/usb" in hinted_pop
    assert "force-recreate" in hinted_pop

    # Read-only USB node OR missing /sys/bus/usb triggers userns / udev hint
    ro_usb = tmp_path / "ro_usb"
    ro_bus1 = ro_usb / "001"
    ro_bus1.mkdir(parents=True)
    ro_node = ro_bus1 / "004"
    ro_node.write_bytes(b"")
    ro_node.chmod(0o444)
    sup_ro = NutSupervisor(usb_bus_root=ro_usb)
    hinted_ro = sup_ro._append_usb_driver_hint("libusb1: Could not open any HID devices: no USB buses found")
    assert "read-only or userns-unmapped" in hinted_ro
    assert "userns_mode" in hinted_ro
    assert "install.sh --update" in hinted_ro
    assert "0660" in hinted_ro

    sup_no_sysfs = NutSupervisor(usb_bus_root=populated_usb, sys_usb_root=tmp_path / "missing_sysfs")
    hinted_no_sysfs = sup_no_sysfs._append_usb_driver_hint(
        "libusb1: Could not open any HID devices: no USB buses found"
    )
    assert "/sys/bus/usb/devices is missing" in hinted_no_sysfs
    assert "install.sh --update" in hinted_no_sysfs

    # Non-USB error passes through untouched
    other = "snmp-ups: unknown MIB profile"
    assert sup_pop._append_usb_driver_hint(other) == other


@pytest.mark.asyncio
async def test_support_bundle_options_presets_custom_and_secret_redaction(
    db, event_log, tmp_path: Path
) -> None:
    nut_dir = tmp_path / "nut"
    nut_dir.mkdir()
    (nut_dir / "nut.conf").write_text("MODE=netserver\n", encoding="utf-8")
    (nut_dir / "ups.conf").write_text(
        "[CyberPower]\n"
        "  driver = snmp-ups\n"
        "  port = 192.168.1.40\n"
        "  community = SuperSecretCommunity99!\n"
        "  authPassword = SuperSecretAuthPassword99!\n"
        "  privPassword = SuperSecretPrivPassword99!\n",
        encoding="utf-8",
    )
    (nut_dir / "upsd.conf").write_text("LISTEN 127.0.0.1 3494\n", encoding="utf-8")
    (nut_dir / "upsd.users").write_text(
        "[admin]\n  password = SuperSecretAdminUpsdPass99!\n  actions = SET\n",
        encoding="utf-8",
    )
    (nut_dir / "upsmon.conf").write_text(
        "MONITOR CyberPower@127.0.0.1:3494 1 admin SuperSecretUpsmonPass99! primary\n",
        encoding="utf-8",
    )

    host_bkp = nut_dir / ".host_nut_backup" / "20261215T000000Z"
    host_bkp.mkdir(parents=True)
    (host_bkp / "ups.conf").write_text(
        "[OldUps]\n  driver = snmp-ups\n  port = 192.168.1.40\n  community = LegacySecretCommunity88!\n",
        encoding="utf-8",
    )

    # Seed sensitive DB records
    await db.execute(
        """
        UPDATE notification_providers
        SET enabled = 1,
            config_json = ?
        WHERE provider_type = 'pushover'
        """,
        (
            json.dumps(
                {
                    "user_key": "PushoverSecretUserKey77!",
                    "api_token": "PushoverSecretApiToken77!",
                }
            ),
        ),
    )
    await db.execute(
        """
        INSERT INTO notification_providers (provider_type, enabled, config_json, updated_at)
        VALUES ('discord', 1, ?, '2026-12-15T00:00:00Z')
        ON CONFLICT(provider_type) DO UPDATE SET config_json = excluded.config_json
        """,
        (
            json.dumps(
                {
                    "webhook_url": "https://discord.com/api/webhooks/123456/DiscordSecretWebhookToken77!"
                }
            ),
        ),
    )
    await db.execute(
        """
        INSERT INTO auth_config (id, enabled, username, password_hash, password_salt, session_secret, updated_at)
        VALUES (1, 1, 'admin', 'SecretScryptHash77!', 'SecretSalt77!', 'SecretSessionKey77!', '2026-12-15T00:00:00Z')
        ON CONFLICT(id) DO UPDATE SET
            password_hash = excluded.password_hash,
            password_salt = excluded.password_salt,
            session_secret = excluded.session_secret
        """
    )
    await db.execute(
        """
        INSERT INTO nut_client_accounts (username, password_enc, role, notes, created_at, updated_at)
        VALUES ('pve_mon', 'FernetEncryptedSecretBlob77!', 'secondary', 'Proxmox', '2026-12-15', '2026-12-15')
        """
    )
    await event_log.record("system", "info", "test_event", "Sample support event")

    sup = NutSupervisor(
        supervisor_conf=tmp_path / "nonexistent_supervisord.conf",
        nut_dir=nut_dir,
        usb_bus_root=tmp_path / "empty_usb",
    )
    mgr = NutConfigManager(nut_dir, sup, event_log)

    app = FastAPI()
    app.include_router(system_router)
    app.state.db = db
    app.state.event_log = event_log
    app.state.supervisor = sup
    app.state.nut_manager = mgr
    app.state.role = "main"
    app.state.nut_active = True

    secrets_that_must_never_leak = (
        "SuperSecretCommunity99!",
        "SuperSecretAuthPassword99!",
        "SuperSecretPrivPassword99!",
        "SuperSecretAdminUpsdPass99!",
        "SuperSecretUpsmonPass99!",
        "LegacySecretCommunity88!",
        "PushoverSecretUserKey77!",
        "PushoverSecretApiToken77!",
        "DiscordSecretWebhookToken77!",
        "SecretScryptHash77!",
        "SecretSalt77!",
        "SecretSessionKey77!",
        "FernetEncryptedSecretBlob77!",
    )

    with TestClient(app) as client:
        # 1. Options metadata
        opts_res = client.get("/api/system/support-bundle/options")
        assert opts_res.status_code == 200
        opts = opts_res.json()
        assert "system_summary" in opts["simple_sections"]
        assert "usb_hardware_diag" in opts["simple_sections"]
        assert "database_config" not in opts["simple_sections"]
        assert "database_config" in opts["full_sections"]
        assert len(opts["sections"]) == 8

        # 2. Simple (default) bundle
        simple_res = client.post("/api/system/support-bundle", json={"preset": "simple"})
        assert simple_res.status_code == 200
        assert simple_res.headers["content-type"] == "application/zip"
        assert "webnut-support-simple-" in simple_res.headers["content-disposition"]

        with zipfile.ZipFile(io.BytesIO(simple_res.content)) as zf:
            names = set(zf.namelist())
            assert "manifest.json" in names
            assert "summary.json" in names
            assert "nut_configs/ups.conf" in names
            assert "hardware/usb_and_drivers.txt" in names
            assert "events/activity_logs.json" in names
            assert "database/config_snapshot.json" not in names
            assert "system/environment_and_network.txt" not in names

            for member in names:
                text = zf.read(member).decode("utf-8", errors="replace")
                for secret in secrets_that_must_never_leak:
                    assert secret not in text, f"Leaked {secret} in {member}"

        # 3. Full System bundle
        full_res = client.post("/api/system/support-bundle", json={"preset": "full"})
        assert full_res.status_code == 200
        assert "webnut-support-full-" in full_res.headers["content-disposition"]

        with zipfile.ZipFile(io.BytesIO(full_res.content)) as zf:
            names = set(zf.namelist())
            assert "database/config_snapshot.json" in names
            assert "system/environment_and_network.txt" in names
            assert "clients/connected_clients.json" in names
            assert "nut_backups/host_nut_backup/20261215T000000Z/ups.conf" in names

            for member in names:
                text = zf.read(member).decode("utf-8", errors="replace")
                for secret in secrets_that_must_never_leak:
                    assert secret not in text, f"Leaked {secret} in {member}"

            db_snap = json.loads(zf.read("database/config_snapshot.json").decode("utf-8"))
            assert db_snap["nut_client_accounts"][0]["username"] == "pve_mon"
            assert "password_enc" not in db_snap["nut_client_accounts"][0]

        # 4. Custom selection (Advanced menu)
        custom_res = client.post(
            "/api/system/support-bundle",
            json={"preset": "custom", "sections": ["system_summary", "usb_hardware_diag"]},
        )
        assert custom_res.status_code == 200
        with zipfile.ZipFile(io.BytesIO(custom_res.content)) as zf:
            assert set(zf.namelist()) == {
                "manifest.json",
                "summary.json",
                "hardware/usb_and_drivers.txt",
            }
