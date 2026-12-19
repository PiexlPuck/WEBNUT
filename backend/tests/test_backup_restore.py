"""Tests for Backup & Restore (.zip) presets, inspection, zip-slip protection, and cross-instance restore."""

from __future__ import annotations

import io
import json
from pathlib import Path
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.api.system import router as system_router
from app.database import Database
from app.nut.manager import NutConfigManager
from app.nut.supervisor import NutSupervisor
from app.services.crypto import SecretBox
from app.services.event_log import EventLogService
from app.services.ssh_keys import SshKeyStore


def _build_test_app(
    db: Database,
    event_log: EventLogService,
    nut_dir: Path,
    data_dir: Path,
) -> tuple[FastAPI, SecretBox, SshKeyStore]:
    secret_box = SecretBox(data_dir)
    ssh_key_store = SshKeyStore(data_dir, secret_box=secret_box)
    sup = NutSupervisor(
        supervisor_conf=data_dir / "nonexistent_supervisord.conf",
        nut_dir=nut_dir,
        usb_bus_root=data_dir / "empty_usb",
    )
    mgr = NutConfigManager(nut_dir, sup, event_log, nut_active=False)

    app = FastAPI()
    app.include_router(system_router)
    app.state.db = db
    app.state.event_log = event_log
    app.state.secret_box = secret_box
    app.state.ssh_key_store = ssh_key_store
    app.state.supervisor = sup
    app.state.nut_manager = mgr
    app.state.role = "main"
    app.state.nut_active = False
    return app, secret_box, ssh_key_store


@pytest.mark.asyncio
async def test_backup_presets_readable_nut_folder_inspect_and_zip_slip(
    db: Database, event_log: EventLogService, tmp_path: Path
) -> None:
    nut_dir = tmp_path / "src_nut"
    data_dir = tmp_path / "src_data"
    nut_dir.mkdir()
    data_dir.mkdir()

    ups_conf_text = (
        "[CyberPower]\n"
        "  driver = usbhid-ups\n"
        "  port = auto\n"
        "  vendorid = \"0764\"\n"
    )
    upsd_users_text = "[admin]\n  password = LiveBackupAdminPass!\n  actions = SET\n"
    (nut_dir / "nut.conf").write_text("MODE=netserver\n", encoding="utf-8")
    (nut_dir / "ups.conf").write_text(ups_conf_text, encoding="utf-8")
    (nut_dir / "upsd.conf").write_text("LISTEN 127.0.0.1 3494\n", encoding="utf-8")
    (nut_dir / "upsd.users").write_text(upsd_users_text, encoding="utf-8")
    (nut_dir / "upsmon.conf").write_text(
        "MONITOR CyberPower@127.0.0.1:3494 1 admin LiveBackupAdminPass! primary\n",
        encoding="utf-8",
    )

    app, secret_box, ssh_key_store = _build_test_app(db, event_log, nut_dir, data_dir)
    ssh_key_store.ensure_keypair()
    await db.execute(
        """
        INSERT INTO hosts (
            name, ip_or_host, mac_address, ssh_password_enc, created_at, updated_at
        ) VALUES ('Proxmox', '192.168.1.10', 'AA:BB:CC:DD:EE:FF', ?, '2026-12-19', '2026-12-19')
        """,
        (secret_box.encrypt("HostSshPass123!"),),
    )

    with TestClient(app) as client:
        # 1. Options metadata
        opt_res = client.get("/api/system/backup/options")
        assert opt_res.status_code == 200
        opts = opt_res.json()
        assert len(opts["sections"]) == 7
        assert "nut_configs" in opts["full_sections"]
        assert "history_and_logs" in opts["full_sections"]
        assert opts["nut_only_sections"] == ["nut_configs"]
        assert "nut_configs" not in opts["webnut_only_sections"]
        assert "history_and_logs" not in opts["webnut_only_sections"]

        # 2. Full System preset includes viewable nut_configs/ + all webnut_config/*.json
        full_res = client.post("/api/system/backup/create", json={"preset": "full"})
        assert full_res.status_code == 200
        assert full_res.headers["content-type"] == "application/zip"
        assert "webnut-backup-full-" in full_res.headers["content-disposition"]
        with zipfile.ZipFile(io.BytesIO(full_res.content)) as zf:
            names = set(zf.namelist())
            assert "manifest.json" in names
            assert "README.txt" in names
            assert "nut_configs/ups.conf" in names
            assert "nut_configs/upsd.users" in names
            assert zf.read("nut_configs/ups.conf").decode("utf-8") == ups_conf_text
            assert zf.read("nut_configs/upsd.users").decode("utf-8") == upsd_users_text
            assert "webnut_config/hosts_and_clients.json" in names
            assert "webnut_config/auth_and_ssh.json" in names
            assert "webnut_config/history_and_logs.json" in names

        # 3. NUT Configs Only preset
        nut_res = client.post("/api/system/backup/create", json={"preset": "nut_only"})
        assert nut_res.status_code == 200
        with zipfile.ZipFile(io.BytesIO(nut_res.content)) as zf:
            names = set(zf.namelist())
            assert "nut_configs/ups.conf" in names
            assert not any(n.startswith("webnut_config/") for n in names)

        # 4. WebNUT Config Only preset
        wn_res = client.post("/api/system/backup/create", json={"preset": "webnut_only"})
        assert wn_res.status_code == 200
        with zipfile.ZipFile(io.BytesIO(wn_res.content)) as zf:
            names = set(zf.namelist())
            assert not any(n.startswith("nut_configs/") for n in names)
            assert "webnut_config/hosts_and_clients.json" in names
            assert "webnut_config/history_and_logs.json" not in names

        # 5. Custom preset
        custom_res = client.post(
            "/api/system/backup/create",
            json={"preset": "custom", "sections": ["nut_configs", "hosts_and_clients"]},
        )
        assert custom_res.status_code == 200
        with zipfile.ZipFile(io.BytesIO(custom_res.content)) as zf:
            names = set(zf.namelist())
            assert "nut_configs/ups.conf" in names
            assert "webnut_config/hosts_and_clients.json" in names
            assert "webnut_config/alerts_and_integrations.json" not in names

        # 6. Inspect valid backup
        insp_res = client.post(
            "/api/system/backup/inspect",
            content=full_res.content,
            headers={"Content-Type": "application/zip"},
        )
        assert insp_res.status_code == 200
        insp = insp_res.json()
        assert insp["valid"] is True
        assert insp["preset"] == "full"
        assert "ups.conf" in insp["nut_files"]
        host_sec = next(s for s in insp["sections"] if s["id"] == "hosts_and_clients")
        assert "1 host(s)" in host_sec["summary"]

        # 7. Reject zip-slip traversal and bad zip
        bad_buf = io.BytesIO()
        with zipfile.ZipFile(bad_buf, "w") as zf:
            zf.writestr("../evil.conf", "bad")
        slip_res = client.post(
            "/api/system/backup/inspect",
            content=bad_buf.getvalue(),
            headers={"Content-Type": "application/zip"},
        )
        assert slip_res.status_code == 400
        assert "unsafe path" in slip_res.json()["detail"].lower()

        not_zip = client.post(
            "/api/system/backup/inspect",
            content=b"not a zip file",
            headers={"Content-Type": "application/zip"},
        )
        assert not_zip.status_code == 400


@pytest.mark.asyncio
async def test_cross_instance_restore_reencrypts_secrets_and_supports_selective_restore(
    db: Database, event_log: EventLogService, tmp_path: Path
) -> None:
    # Source instance with its own SecretBox key, SSH keypair, DB secrets, and NUT configs
    src_nut = tmp_path / "src_nut"
    src_data = tmp_path / "src_data"
    src_nut.mkdir()
    src_data.mkdir()

    (src_nut / "nut.conf").write_text("MODE=netserver\n", encoding="utf-8")
    (src_nut / "ups.conf").write_text(
        "[PrimaryUPS]\n  driver = usbhid-ups\n  port = auto\n",
        encoding="utf-8",
    )
    (src_nut / "upsd.conf").write_text("LISTEN 127.0.0.1 3494\n", encoding="utf-8")
    (src_nut / "upsd.users").write_text(
        "[admin]\n  password = RestoredNutPassword!\n  actions = SET\n",
        encoding="utf-8",
    )
    (src_nut / "upsmon.conf").write_text(
        "MONITOR PrimaryUPS@127.0.0.1:3494 1 admin RestoredNutPassword! primary\n",
        encoding="utf-8",
    )

    src_app, src_box, src_ssh = _build_test_app(db, event_log, src_nut, src_data)
    src_priv, src_pub = src_ssh.ensure_keypair()

    await db.execute(
        """
        INSERT INTO hosts (
            name, ip_or_host, mac_address, ssh_password_enc, ssh_sudo_password_enc,
            wake_state, wake_attempt, created_at, updated_at
        ) VALUES ('NAS', '192.168.1.50', '11:22:33:44:55:66', ?, ?, 'WAKING', 2, '2026-12-19', '2026-12-19')
        """,
        (src_box.encrypt("NasSshSecret!"), src_box.encrypt("NasSudoSecret!")),
    )
    await db.execute(
        """
        INSERT INTO nut_client_accounts (username, password_enc, role, notes, created_at, updated_at)
        VALUES ('nas_mon', ?, 'secondary', 'TrueNAS', '2026-12-19', '2026-12-19')
        """,
        (src_box.encrypt("NasMonSecret!"),),
    )
    await db.execute(
        """
        UPDATE notification_providers
        SET enabled = 1, config_json = ?
        WHERE provider_type = 'pushover'
        """,
        (
            src_box.encrypt_prefixed(
                json.dumps({"user_key": "PO_USER_XYZ", "api_token": "PO_TOKEN_XYZ"})
            ),
        ),
    )
    await db.execute(
        "UPDATE onboarding_state SET instance_name = 'Source WebNUT' WHERE id = 1"
    )

    with TestClient(src_app) as src_client:
        backup_res = src_client.post("/api/system/backup/create", json={"preset": "full"})
        assert backup_res.status_code == 200
        full_zip = backup_res.content

    # Target instance: brand-new DB, brand-new SecretBox key, separate nut_dir and ssh_key_store
    dst_db = Database(tmp_path / "dst_app.db")
    await dst_db.connect()
    try:
        dst_event_log = EventLogService(dst_db)
        dst_nut = tmp_path / "dst_nut"
        dst_data = tmp_path / "dst_data"
        dst_nut.mkdir()
        dst_data.mkdir()
        (dst_nut / "ups.conf").write_text(
            "[OldTargetUPS]\n  driver = dummy-ups\n  port = dummy.dev\n",
            encoding="utf-8",
        )
        dst_app, dst_box, dst_ssh = _build_test_app(dst_db, dst_event_log, dst_nut, dst_data)
        assert dst_box.key_path.read_bytes() if dst_box.key_path.exists() else b"" != src_box.key_path.read_bytes()

        with TestClient(dst_app) as dst_client:
            # 1. Selective restore of ONLY nut_configs leaves destination hosts empty
            sel_res = dst_client.post(
                "/api/system/backup/restore?sections=nut_configs&reload_nut=false",
                content=full_zip,
                headers={"Content-Type": "application/zip"},
            )
            assert sel_res.status_code == 200
            sel_body = sel_res.json()
            assert sel_body["restored_sections"] == ["nut_configs"]
            assert "[PrimaryUPS]" in (dst_nut / "ups.conf").read_text(encoding="utf-8")
            assert list((dst_nut / ".backups").glob("pre-restore-*/ups.conf"))
            assert await dst_db.fetch_all("SELECT * FROM hosts") == []

            # 2. Full restore re-encrypts all secrets with target's brand-new SecretBox key
            full_restore = dst_client.post(
                "/api/system/backup/restore?reload_nut=false",
                content=full_zip,
                headers={"Content-Type": "application/zip"},
            )
            assert full_restore.status_code == 200
            fr_body = full_restore.json()
            assert fr_body["ok"] is True
            assert "hosts_and_clients" in fr_body["restored_sections"]
            assert "auth_and_ssh" in fr_body["restored_sections"]

            # Verify target secret key differs from source secret key
            assert dst_box.key_path.read_bytes().strip() != src_box.key_path.read_bytes().strip()

            # Verify host secrets decrypt cleanly with target SecretBox & wake_state reset
            hosts = await dst_db.fetch_all("SELECT * FROM hosts")
            assert len(hosts) == 1
            assert hosts[0]["name"] == "NAS"
            assert hosts[0]["wake_state"] == "IDLE"
            assert hosts[0]["wake_attempt"] == 0
            assert dst_box.decrypt(hosts[0]["ssh_password_enc"]) == "NasSshSecret!"
            assert dst_box.decrypt(hosts[0]["ssh_sudo_password_enc"]) == "NasSudoSecret!"

            # Verify monitor account password re-encrypted cleanly
            accts = await dst_db.fetch_all("SELECT * FROM nut_client_accounts")
            assert len(accts) == 1
            assert dst_box.decrypt(accts[0]["password_enc"]) == "NasMonSecret!"

            # Verify notification provider JSON re-encrypted cleanly
            po = await dst_db.fetch_one(
                "SELECT config_json FROM notification_providers WHERE provider_type = 'pushover'"
            )
            assert po is not None
            po_plain = json.loads(dst_box.decrypt_or_plain(po["config_json"]))
            assert po_plain["user_key"] == "PO_USER_XYZ"
            assert po_plain["api_token"] == "PO_TOKEN_XYZ"

            # Verify instance identity restored
            ob = await dst_db.fetch_one("SELECT instance_name FROM onboarding_state WHERE id = 1")
            assert ob is not None and ob["instance_name"] == "Source WebNUT"

            # Verify Ed25519 SSH keypair restored & encrypted under target SecretBox
            dst_priv, dst_pub = dst_ssh.ensure_keypair()
            assert dst_priv == src_priv
            assert dst_pub == src_pub
    finally:
        await dst_db.close()
