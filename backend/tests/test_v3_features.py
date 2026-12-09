"""Tests for WEBNUT v3.0.0 features: Auth, Multi-Provider Alerts, SSH Keys, WoL Relay, Migration Check."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from app.api.auth import router as auth_router
from app.api.control import router as control_router
from app.api.hosts import router as hosts_router
from app.api.notifications import router as notifications_router
from app.api.nut import router as nut_router
from app.main import is_auth_exempt_path, is_same_origin_headers
from app.models.schemas import WebhookProviderConfigRequest
from app.notifications.dispatcher import NotificationDispatcher
from app.nut.client import NutTcpClient
from app.nut.manager import NutConfigManager
from app.nut.supervisor import NutSupervisor
from app.services.auth import SESSION_COOKIE_NAME, AuthService
from app.services.crypto import SecretBox
from app.services.ssh_keys import SshKeyStore, load_paramiko_pkey
from app.services.ws_hub import WebSocketHub


@pytest.mark.asyncio
async def test_migration_v17_schema_and_auth_middleware(db):
    row = await db.fetch_one("SELECT * FROM auth_config WHERE id = 1")
    assert row is not None
    assert int(row["enabled"]) == 0
    assert row["session_secret"]

    cols = await db.fetch_all("PRAGMA table_info(hosts)")
    col_names = {c["name"] for c in cols}
    assert {"ssh_auth_type", "ssh_private_key_enc", "wol_repeater_node_id"}.issubset(col_names)

    auth_svc = AuthService(db)
    app = FastAPI()
    app.state.auth_service = auth_svc

    @app.middleware("http")
    async def guard(request, call_next):
        if request.url.path.startswith("/api/") and request.url.path not in (
            "/api/health",
            "/api/auth/status",
            "/api/auth/login",
            "/api/auth/logout",
        ):
            if await auth_svc.is_enabled():
                tok = request.cookies.get(SESSION_COOKIE_NAME)
                if await auth_svc.verify_session_token(tok) is None:
                    return JSONResponse(status_code=401, content={"detail": "Authentication required"})
        return await call_next(request)

    app.include_router(auth_router)

    @app.get("/api/health")
    async def health():
        return {"status": "ok"}

    @app.get("/api/protected")
    async def protected():
        return {"ok": True}

    client = TestClient(app)

    # Disabled by default -> allowed
    assert client.get("/api/protected").status_code == 200

    # Enable auth -> requires password, returns session cookie to caller
    r_bad = client.put("/api/auth/config", json={"enabled": True, "username": "admin", "password": ""})
    assert r_bad.status_code == 422

    r_cfg = client.put(
        "/api/auth/config",
        json={"enabled": True, "username": "brayd", "password": "super-secret-password"},
    )
    assert r_cfg.status_code == 200
    assert r_cfg.json()["enabled"] is True

    # Logout clears cookie -> protected returns 401 while health & auth/status remain open
    assert client.post("/api/auth/logout").status_code == 200
    assert client.get("/api/protected").status_code == 401
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/auth/status").json()["authenticated"] is False

    # Wrong password rejected
    assert (
        client.post("/api/auth/login", json={"username": "brayd", "password": "wrong"}).status_code
        == 401
    )

    # Valid login restores session
    r_login = client.post(
        "/api/auth/login",
        json={"username": "brayd", "password": "super-secret-password"},
    )
    assert r_login.status_code == 200
    assert r_login.json()["authenticated"] is True
    assert client.get("/api/protected").status_code == 200

    # Modifying or disabling active auth requires current_password verification
    r_no_cur = client.put(
        "/api/auth/config",
        json={"enabled": False, "username": "brayd", "password": ""},
    )
    assert r_no_cur.status_code == 401
    assert (
        client.put(
            "/api/auth/config",
            json={
                "enabled": True,
                "username": "brayd",
                "password": "UpdatedPassword#2026",
                "current_password": "super-secret-password",
            },
        ).status_code
        == 200
    )

    # Exact auth exemption & CSRF/CSWSH origin helpers
    assert is_auth_exempt_path("/api/repeaters/join") is True
    assert is_auth_exempt_path("/api/repeaters/pair") is False
    assert is_auth_exempt_path("/api/integrations/homeassistant/info") is True
    assert is_auth_exempt_path("/api/integrations/homeassistant/preview") is False
    assert is_auth_exempt_path("/api/integrations/homeassistant/package.zip") is False
    assert is_same_origin_headers({"origin": "http://192.168.1.10:8765", "host": "192.168.1.10:8765"}) is True
    assert is_same_origin_headers({"origin": "https://evil.example", "host": "192.168.1.10:8765"}) is False


@pytest.mark.asyncio
async def test_multi_provider_notifications_dispatch_and_masking(db, event_log):
    captured: list[tuple[str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append((str(request.url), {"content": request.content.decode("utf-8", errors="replace")}))
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    box = SecretBox(Path(db.db_path).parent)
    async with httpx.AsyncClient(transport=transport) as http_client:
        dispatcher = NotificationDispatcher(
            db, event_log, http_client=http_client, secret_box=box
        )

        await dispatcher.update_webhook_provider_config(
            "discord",
            WebhookProviderConfigRequest(
                enabled=True,
                url="https://discord.com/api/webhooks/123/abc",
                token="",
                topic="",
            ),
        )
        await dispatcher.update_webhook_provider_config(
            "slack",
            WebhookProviderConfigRequest(
                enabled=True,
                url="https://hooks.slack.com/services/T0/B0/XX",
                token="",
                topic="",
            ),
        )
        await dispatcher.update_webhook_provider_config(
            "ntfy",
            WebhookProviderConfigRequest(
                enabled=True,
                url="https://ntfy.example.local",
                token="tk_secret",
                topic="webnut-alerts",
            ),
        )
        await dispatcher.update_webhook_provider_config(
            "webhook",
            WebhookProviderConfigRequest(
                enabled=True,
                url="https://hooks.example.local/nut",
                token="wh_secret",
                topic="",
            ),
        )

        settings_view = await dispatcher.get_settings()
        assert settings_view.discord.url == "********"
        assert settings_view.slack.url == "********"
        assert settings_view.ntfy.topic == "webnut-alerts"
        assert settings_view.ntfy.token == "********"
        assert settings_view.webhook.url == "********"

        results = await dispatcher.dispatch_event(
            "ups_on_battery",
            "UPS On Battery",
            "Main rack switched to battery",
        )
        assert len(results) == 4
        assert all(r.success for r in results)
        urls = [u for u, _ in captured]
        assert "https://discord.com/api/webhooks/123/abc" in urls
        assert "https://hooks.slack.com/services/T0/B0/XX" in urls
        assert "https://ntfy.example.local" in urls
        assert "https://hooks.example.local/nut" in urls

        # Verify ntfy test notification with Unicode em-dash succeeds without UnicodeEncodeError
        ntfy_test = await dispatcher.send_test("ntfy")
        assert ntfy_test.success is True
        assert ntfy_test.provider == "ntfy"

        test_res = await dispatcher.send_test("discord")
        assert test_res.success is True
        assert test_res.provider == "discord"

        # Verify SSRF loopback & metadata URLs are blocked and DB config_json is encrypted
        with pytest.raises(ValueError):
            await dispatcher.update_webhook_provider_config(
                "webhook",
                WebhookProviderConfigRequest(
                    enabled=True,
                    url="http://127.0.0.1:3494/internal",
                    token="",
                    topic="",
                ),
            )
        with pytest.raises(ValueError):
            await dispatcher.update_webhook_provider_config(
                "webhook",
                WebhookProviderConfigRequest(
                    enabled=True,
                    url="http://169.254.169.254/latest/meta-data/",
                    token="",
                    topic="",
                ),
            )
        raw_discord_row = await db.fetch_one(
            "SELECT config_json FROM notification_providers WHERE provider_type = 'discord'"
        )
        assert raw_discord_row is not None
        assert str(raw_discord_row["config_json"]).startswith("enc:v1:")
        assert "webhooks/123/abc" not in str(raw_discord_row["config_json"])


@pytest.mark.asyncio
async def test_ssh_keystore_and_wol_diagnostic_and_migration_check(tmp_path: Path, db, event_log):
    data_dir = tmp_path / "data"
    nut_dir = tmp_path / "nut"
    backup_dir = nut_dir / ".host_nut_backup" / "20261209T000000Z"
    backup_dir.mkdir(parents=True)

    (backup_dir / "nut.conf").write_text("MODE=netserver\n", encoding="utf-8")
    (nut_dir / "nut.conf").write_text("MODE=netserver\n", encoding="utf-8")
    (backup_dir / "ups.conf").write_text(
        "[apc]\n\tdriver = snmp-ups\n\tport = 192.168.1.50\n\tcommunity = old-secret-comm\n",
        encoding="utf-8",
    )
    (nut_dir / "ups.conf").write_text(
        "[apc]\n\tdriver = snmp-ups\n\tport = 192.168.1.50\n\tcommunity = new-secret-comm\n\tdesc = Edited\n",
        encoding="utf-8",
    )
    (nut_dir / "upsd.conf").write_text("LISTEN 0.0.0.0 3493\n", encoding="utf-8")
    (backup_dir / "upsd.users").write_text("[admin]\n\tpassword = old-admin-pass\n", encoding="utf-8")
    (nut_dir / "upsd.users").write_text("[admin]\n\tpassword = new-admin-pass\n", encoding="utf-8")
    (nut_dir / "upsmon.conf").write_text("MINSUPPLIES 1\n", encoding="utf-8")

    secret_box = SecretBox(data_dir)
    key_store = SshKeyStore(data_dir, secret_box=secret_box)
    pub = key_store.get_public_key()
    priv = key_store.get_private_key_pem()
    assert pub.startswith("ssh-ed25519 ")
    assert (data_dir / "id_ed25519.enc").is_file()
    assert not (data_dir / "id_ed25519").exists()
    assert key_store.get_fingerprint().startswith("SHA256:")
    assert load_paramiko_pkey(priv) is not None

    supervisor = NutSupervisor(nut_dir=nut_dir)
    nut_manager = NutConfigManager(nut_dir, supervisor, event_log, nut_active=False)

    repeater_hub = SimpleNamespace(
        get_node_name=lambda node_id: "VLAN100-Pi",
        resolve_remote_ups=lambda name: (1, "VLAN100-Pi", "rack_apc")
        if name == "vlan100_rack_apc"
        else None,
        call_rpc=AsyncMock(return_value={"ok": True, "message": "OK"}),
        send_wol_via_repeater=AsyncMock(
            return_value={
                "targets": ["192.168.100.255:9", "192.168.100.255:7"],
                "interfaces": ["192.168.100.25 -> 192.168.100.255"],
            }
        ),
    )

    app = FastAPI()
    app.include_router(hosts_router)
    app.include_router(nut_router)
    app.include_router(notifications_router)
    app.include_router(control_router)
    app.state.db = db
    app.state.event_log = event_log
    app.state.secret_box = secret_box
    app.state.ssh_key_store = key_store
    app.state.ws_hub = WebSocketHub()
    app.state.repeater_hub = repeater_hub
    app.state.nut_manager = nut_manager
    app.state.nut_client = NutTcpClient(host="127.0.0.1", port=34999)
    app.state.nut_active = False

    client = TestClient(app)

    pk_res = client.get("/api/hosts/ssh-public-key")
    assert pk_res.status_code == 200
    assert pk_res.json()["public_key"].startswith("ssh-ed25519 ")

    # Create host configured with SSH key auth + Repeater WoL relay
    h_res = client.post(
        "/api/hosts",
        json={
            "name": "Proxmox-1",
            "ip_or_host": "192.168.100.100",
            "mac_address": "9C:6B:00:83:62:96",
            "ssh_username": "root",
            "ssh_auth_type": "key",
            "wol_repeater_node_id": 1,
        },
    )
    assert h_res.status_code == 201
    host_id = h_res.json()["id"]
    assert h_res.json()["ssh_auth_type"] == "key"
    assert h_res.json()["wol_repeater_node_id"] == 1

    diag_res = client.post(f"/api/hosts/{host_id}/wol-diagnostic")
    assert diag_res.status_code == 200
    diag = diag_res.json()
    assert diag["relay_mode"] == "repeater"
    assert diag["relay_node_name"] == "VLAN100-Pi"
    assert "192.168.100.255:9" in diag["targets_sent"]

    # Pre-cutover NUT migration check + diff (verify secrets redacted!)
    mig_res = client.get("/api/nut/migration-check")
    assert mig_res.status_code == 200
    mig = mig_res.json()
    assert mig["migration_mode"] is True
    assert mig["backup_timestamp"] == "20261209T000000Z"
    assert mig["ready"] is True
    ups_diff = next(d for d in mig["diffs"] if d["filename"] == "ups.conf")
    assert ups_diff["changed"] is True
    assert "+\tdesc = Edited" in ups_diff["diff"]
    assert "old-secret-comm" not in ups_diff["diff"]
    assert "new-secret-comm" not in ups_diff["diff"]
    users_diff = next(d for d in mig["diffs"] if d["filename"] == "upsd.users")
    assert "old-admin-pass" not in users_diff["diff"]
    assert "new-admin-pass" not in users_diff["diff"]

    # Remote Repeater UPS instant command regression test (BUG-01)
    cmd_res = client.post(
        "/api/control/vlan100_rack_apc/command",
        json={"command": "beeper.mute", "confirm_dangerous": False},
    )
    assert cmd_res.status_code == 200
    assert cmd_res.json()["ok"] is True
    assert cmd_res.json()["command"] == "beeper.mute"
    repeater_hub.call_rpc.assert_awaited_once_with(
        1, "run_command", {"ups_name": "rack_apc", "command": "beeper.mute"}
    )
