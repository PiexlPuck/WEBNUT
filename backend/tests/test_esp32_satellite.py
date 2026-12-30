"""End-to-end tests for ESP32-S3 Secure Telemetry Satellite pairing, E2EE WS, and revocation."""

from __future__ import annotations

import base64
import os
import threading
import time
from pathlib import Path

from fastapi.testclient import TestClient

from app.config import settings
from app.main import app
from app.services.crypto import SecretBox
from app.services.satellite_crypto import (
    SatelliteCipherSession,
    SatelliteMasterKeys,
    b64_decode_strict,
    b64_encode,
    compute_ecdh_shared_secret,
    compute_join_mac,
    derive_master_keys,
    derive_session_keys,
    generate_p256_keypair,
    open_pair_confirm,
    open_revocation_receipt,
)


def _configure_temp_env(monkeypatch, tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    nut_dir = tmp_path / "nut"
    data_dir.mkdir(parents=True, exist_ok=True)
    nut_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(settings, "webnut_role", "main")
    monkeypatch.setattr(settings, "webnut_nut_active", True)
    monkeypatch.setattr(settings, "webnut_data_dir", data_dir)
    monkeypatch.setattr(settings, "webnut_nut_dir", nut_dir)
    monkeypatch.setattr(settings, "webnut_update_check_interval_sec", 86400)


class SimulatedEsp32Satellite:
    """Client-side implementation matching firmware/esp32-s3-satellite."""

    def __init__(self, device_id: str, node_name: str) -> None:
        self.device_id = device_id
        self.node_name = node_name
        self.master_keys: SatelliteMasterKeys | None = None
        self.node_id: int = 0
        self.node_slug: str = ""

    def build_pair_request(self, join_token: str) -> tuple[dict, object, bytes]:
        priv, pub = generate_p256_keypair()
        client_nonce = os.urandom(16)
        join_mac = compute_join_mac(join_token, self.device_id, self.node_name, pub, client_nonce)
        req = {
            "device_id": self.device_id,
            "node_name": self.node_name,
            "client_pub": b64_encode(pub),
            "client_nonce": b64_encode(client_nonce),
            "join_mac": b64_encode(join_mac),
            "fw_version": "1.0.0",
        }
        return req, priv, client_nonce

    def complete_pairing(
        self, resp: dict, priv_key, client_nonce: bytes, join_token: str
    ) -> dict:
        srv_pub = b64_decode_strict(resp["server_pub"], 65, "server_pub")
        srv_nonce = b64_decode_strict(resp["server_nonce"], 16, "server_nonce")
        shared_z = compute_ecdh_shared_secret(priv_key, srv_pub)
        master = derive_master_keys(shared_z, join_token, client_nonce, srv_nonce, self.device_id)
        confirm = open_pair_confirm(
            master.k_srv_to_dev, self.device_id, client_nonce, srv_nonce, resp["confirm_ct"]
        )
        self.master_keys = master
        self.node_id = int(confirm["node_id"])
        self.node_slug = str(confirm["node_slug"])
        return confirm

    def handshake_ws(self, ws) -> SatelliteCipherSession:
        assert self.master_keys is not None
        client_nonce = os.urandom(16)
        ws.send_json(
            {
                "type": "sat_hello",
                "v": 1,
                "device_id": self.device_id,
                "client_nonce": b64_encode(client_nonce),
                "fw_version": "1.0.0",
            }
        )
        welcome = ws.receive_json()
        assert welcome["type"] == "sat_welcome"
        session_id = welcome["session_id"]
        srv_nonce = b64_decode_strict(welcome["server_nonce"], 16, "server_nonce")
        sk_d2s, sk_s2d = derive_session_keys(self.master_keys, session_id, client_nonce, srv_nonce)
        cipher = SatelliteCipherSession(
            session_id=session_id,
            sk_tx=sk_d2s,
            sk_rx=sk_s2d,
            tx_dir="d2s",
            rx_dir="s2d",
        )
        confirm_msg = cipher.open_frame(
            {"type": "enc", "seq": welcome["confirm"]["seq"], "ct": welcome["confirm"]["ct"]}
        )
        assert confirm_msg["type"] == "welcome_ok"
        assert confirm_msg["node_id"] == self.node_id

        ws.send_json(
            cipher.seal_frame(
                {"type": "hello_ack", "fw_version": "1.0.0", "ups_driver": "simulated"}
            )
        )
        return cipher


def test_satellite_discover_exempt_when_auth_enabled(monkeypatch, tmp_path: Path) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        # Enable Web Auth
        res = client.put(
            "/api/auth/config",
            json={"enabled": True, "username": "admin", "password": "strong-password-123"},
        )
        assert res.status_code == 200

        # Clear the session cookie issued on auth enable to simulate an unauthenticated LAN client
        client.cookies.clear()

        # Regular endpoint requires auth
        assert client.get("/api/repeaters/nodes").status_code == 401

        # Discovery endpoint stays accessible for unpaired ESP32-S3 satellites
        disc = client.get("/api/satellites/discover")
        assert disc.status_code == 200
        body = disc.json()
        assert body["service"] == "webnut"
        assert body["satellite_protocol"] == 1
        assert body["pair_path"] == "/api/satellites/pair"
        assert body["ws_path"] == "/ws/satellite"


def test_satellite_pair_rejects_bad_tampered_and_revoked_tokens(monkeypatch, tmp_path: Path) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        tok_resp = client.post(
            "/api/repeaters/tokens",
            json={"label": "garage-esp", "expires_hours": 1, "max_uses": 1},
        )
        assert tok_resp.status_code == 200
        tok_data = tok_resp.json()
        join_token = tok_data["token"]
        tok_id = tok_data["token_record"]["id"]

        sat = SimulatedEsp32Satellite("esp32s3-001122334455", "Garage ESP")

        # Wrong token MAC
        bad_req, _, _ = sat.build_pair_request("wnjt_wrong_token_value")
        assert client.post("/api/satellites/pair", json=bad_req).status_code == 401

        # Tampered node_name after MAC calculation
        tampered_req, _, _ = sat.build_pair_request(join_token)
        tampered_req["node_name"] = "Evil MITM"
        assert client.post("/api/satellites/pair", json=tampered_req).status_code == 401

        # Revoked token
        assert client.delete(f"/api/repeaters/tokens/{tok_id}").status_code == 200
        rev_req, _, _ = sat.build_pair_request(join_token)
        assert client.post("/api/satellites/pair", json=rev_req).status_code == 401


def test_satellite_e2ee_telemetry_and_security_rejections(monkeypatch, tmp_path: Path) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        tok_resp = client.post(
            "/api/repeaters/tokens",
            json={"label": "rack-esp", "expires_hours": 1, "max_uses": 2},
        )
        join_token = tok_resp.json()["token"]
        sat = SimulatedEsp32Satellite("esp32s3-aabbccddeeff", "Rack ESP")

        pair_req, priv, cnonce = sat.build_pair_request(join_token)
        pair_resp = client.post("/api/satellites/pair", json=pair_req)
        assert pair_resp.status_code == 200
        confirm = sat.complete_pairing(pair_resp.json(), priv, cnonce, join_token)
        assert confirm["ws_path"] == "/ws/satellite"

        with client.websocket_connect("/ws/satellite") as ws:
            cipher = sat.handshake_ws(ws)

            # Send encrypted telemetry
            telem_env = cipher.seal_frame(
                {
                    "type": "telemetry",
                    "ups": {
                        "name": "apc",
                        "description": "APC Back-UPS",
                        "manufacturer": "APC",
                        "model": "BE600M1",
                        "status": "OL",
                        "battery_charge": 98.5,
                        "battery_runtime": 1800,
                        "ups_load": 24,
                        "input_voltage": 121.0,
                        "output_voltage": 120.0,
                    },
                }
            )
            ws.send_json(telem_env)

            # Wait briefly for hub ingestion
            time.sleep(0.15)
            nodes = client.get("/api/repeaters/nodes").json()
            assert len(nodes) == 1
            node = nodes[0]
            assert node["node_type"] == "esp32_satellite"
            assert node["device_id"] == "esp32s3-aabbccddeeff"
            assert node["online"] is True
            assert node["ups_names"] == ["rack_esp_apc"]

            merged = app.state.repeater_hub.get_merged_ups_list()
            assert len(merged) == 1
            assert merged[0]["name"] == "rack_esp_apc"
            assert merged[0]["battery_charge"] == 98.5
            assert merged[0]["status"] == "OL"
            assert merged[0]["source_node_id"] == sat.node_id

            # Heartbeat round-trip works encrypted
            ws.send_json(cipher.seal_frame({"type": "heartbeat", "ts": 12345}))
            hb_ack = cipher.open_frame(ws.receive_json())
            assert hb_ack["type"] == "heartbeat_ack"
            assert hb_ack["ts"] == 12345

            # Replay exact telemetry frame -> server MUST reject and close socket (4005)
            ws.send_json(telem_env)
            try:
                ws.receive_json()
                assert False, "Expected WebSocket close on replayed frame"
            except Exception as exc:
                assert "4005" in str(exc) or exc.__class__.__name__ == "WebSocketDisconnect"

        # Tampered GCM ciphertext -> rejected (4005)
        with client.websocket_connect("/ws/satellite") as ws:
            cipher = sat.handshake_ws(ws)
            bad_env = cipher.seal_frame({"type": "heartbeat", "ts": 99})
            raw_ct = bytearray(base64.b64decode(bad_env["ct"]))
            raw_ct[0] ^= 0xFF
            bad_env["ct"] = base64.b64encode(bytes(raw_ct)).decode("ascii")
            ws.send_json(bad_env)
            try:
                ws.receive_json()
                assert False, "Expected WebSocket close on tampered ciphertext"
            except Exception as exc:
                assert "4005" in str(exc) or exc.__class__.__name__ == "WebSocketDisconnect"

        # Plaintext frame during active E2EE session -> rejected (4005)
        with client.websocket_connect("/ws/satellite") as ws:
            sat.handshake_ws(ws)
            ws.send_json({"type": "heartbeat", "ts": 1})
            try:
                ws.receive_json()
                assert False, "Expected WebSocket close on plaintext frame"
            except Exception as exc:
                assert "4005" in str(exc) or exc.__class__.__name__ == "WebSocketDisconnect"


def test_satellite_online_and_offline_authenticated_unpair(monkeypatch, tmp_path: Path) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        tok_resp = client.post(
            "/api/repeaters/tokens",
            json={"label": "office-esp", "expires_hours": 1, "max_uses": 3},
        )
        join_token = tok_resp.json()["token"]

        # --- Case 1: ONLINE unpair ---
        sat1 = SimulatedEsp32Satellite("esp32s3-111111111111", "Office ESP")
        req1, priv1, cn1 = sat1.build_pair_request(join_token)
        sat1.complete_pairing(client.post("/api/satellites/pair", json=req1).json(), priv1, cn1, join_token)

        unpair_received: dict = {}
        delete_result: dict = {}

        with client.websocket_connect("/ws/satellite") as ws:
            cipher = sat1.handshake_ws(ws)

            def _do_delete():
                delete_result["resp"] = client.delete(f"/api/repeaters/nodes/{sat1.node_id}")

            t = threading.Thread(target=_do_delete)
            t.start()
            frame = ws.receive_json()
            unpair_received.update(cipher.open_frame(frame))
            ws.send_json(cipher.seal_frame({"type": "unpair_ack"}))
            t.join(timeout=5.0)

        assert unpair_received["type"] == "unpair"
        assert delete_result["resp"].status_code == 200
        assert client.get("/api/repeaters/nodes").json() == []

        # --- Case 2: OFFLINE unpair via signed revocation tombstone ---
        sat2 = SimulatedEsp32Satellite("esp32s3-222222222222", "Basement ESP")
        req2, priv2, cn2 = sat2.build_pair_request(join_token)
        sat2.complete_pairing(client.post("/api/satellites/pair", json=req2).json(), priv2, cn2, join_token)
        assert sat2.master_keys is not None

        # Delete while offline
        assert client.delete(f"/api/repeaters/nodes/{sat2.node_id}").status_code == 200

        # Reconnect later -> receives signed sat_revoked bound to fresh client_nonce
        fresh_nonce = os.urandom(16)
        with client.websocket_connect("/ws/satellite") as ws:
            ws.send_json(
                {
                    "type": "sat_hello",
                    "v": 1,
                    "device_id": sat2.device_id,
                    "client_nonce": b64_encode(fresh_nonce),
                    "fw_version": "1.0.0",
                }
            )
            rev_msg = ws.receive_json()
            assert rev_msg["type"] == "sat_revoked"
            srv_nonce = b64_decode_strict(rev_msg["server_nonce"], 16, "server_nonce")

            # Wrong key MUST fail verification (spoofed revocation defense)
            try:
                open_revocation_receipt(
                    os.urandom(32), sat2.device_id, fresh_nonce, srv_nonce, rev_msg["ct"]
                )
                assert False, "Forged key must not verify revocation receipt"
            except ValueError:
                pass

            # Real k_revoke MUST verify cleanly
            receipt = open_revocation_receipt(
                sat2.master_keys.k_revoke, sat2.device_id, fresh_nonce, srv_nonce, rev_msg["ct"]
            )
            assert receipt["action"] == "unpair"
            ws.send_json({"type": "sat_revoked_ack"})


def test_backup_restore_reencrypts_satellite_keys(monkeypatch, tmp_path: Path) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        tok_resp = client.post(
            "/api/repeaters/tokens",
            json={"label": "backup-esp", "expires_hours": 1, "max_uses": 1},
        )
        join_token = tok_resp.json()["token"]
        sat = SimulatedEsp32Satellite("esp32s3-999999999999", "Backup ESP")
        req, priv, cn = sat.build_pair_request(join_token)
        sat.complete_pairing(client.post("/api/satellites/pair", json=req).json(), priv, cn, join_token)

        # Export via HTTP endpoint
        create_res = client.post("/api/system/backup/create", json={"preset": "webnut_only"})
        assert create_res.status_code == 200
        zip_bytes = create_res.content

        # Delete the satellite row so restore proves it comes back
        assert client.delete(f"/api/repeaters/nodes/{sat.node_id}").status_code == 200

        # Swap in a brand new SecretBox key to simulate restoring onto a different instance
        new_box = SecretBox(tmp_path / "new_data")
        orig_box = app.state.secret_box
        orig_hub_box = app.state.repeater_hub.secret_box
        app.state.secret_box = new_box
        app.state.repeater_hub.secret_box = new_box
        try:
            restore_res = client.post(
                "/api/system/backup/restore?sections=schedules_and_repeaters&reload_nut=false",
                content=zip_bytes,
                headers={"Content-Type": "application/zip"},
            )
            assert restore_res.status_code == 200
            body = restore_res.json()
            assert body["ok"] is True
            assert body["restored_sections"] == ["schedules_and_repeaters"]

            # Backup had no revocation tombstone, so restore replaces the table and
            # re-encrypts repeater_nodes.e2ee_keys_enc under new_box.
            # Reconnect cleanly -> full E2EE handshake succeeds with re-encrypted keys!
            with client.websocket_connect("/ws/satellite") as ws:
                cipher = sat.handshake_ws(ws)
                ws.send_json(cipher.seal_frame({"type": "heartbeat", "ts": 777}))
                hb = cipher.open_frame(ws.receive_json())
                assert hb["type"] == "heartbeat_ack"
                assert hb["ts"] == 777
        finally:
            app.state.secret_box = orig_box
            app.state.repeater_hub.secret_box = orig_hub_box


def test_satellite_firmware_info_and_source_zip(monkeypatch, tmp_path: Path) -> None:
    import io
    import zipfile

    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        info_res = client.get("/api/satellites/firmware/info")
        assert info_res.status_code == 200
        info = info_res.json()
        assert info["firmware_version"] == "1.1.0"
        assert info["source_available"] is True
        assert info["factory_bin_url"].endswith("webnut-esp32s3-factory.bin")

        zip_res = client.get("/api/satellites/firmware/source.zip")
        assert zip_res.status_code == 200
        with zipfile.ZipFile(io.BytesIO(zip_res.content), "r") as zf:
            names = set(zf.namelist())
            assert "esp32-s3-satellite/platformio.ini" in names
            assert "esp32-s3-satellite/src/ups_reader.cpp" in names


def test_web_auth_enforces_integration_api_key_and_allows_session(
    monkeypatch, tmp_path: Path
) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        auth_res = client.put(
            "/api/auth/config",
            json={"enabled": True, "username": "admin", "password": "correcthorsebatterystaple"},
        )
        assert auth_res.status_code == 200

        # Active Web UI session cookie can still preview integration endpoints
        assert client.get("/api/integrations/homeassistant/state").status_code == 200
        reveal_res = client.get("/api/integrations/api-key/reveal")
        assert reveal_res.status_code == 200
        api_key = reveal_res.json()["api_key"]
        assert api_key.startswith("wn_")

        # Unauthenticated LAN caller without session cookie or X-API-Key is rejected with 401
        client.cookies.clear()
        assert client.get("/api/integrations/homeassistant/state").status_code == 401

        # External integration caller with X-API-Key succeeds
        ok_res = client.get(
            "/api/integrations/homeassistant/state",
            headers={"X-API-Key": api_key},
        )
        assert ok_res.status_code == 200


def test_backup_restore_preserves_raw_integration_api_key(monkeypatch, tmp_path: Path) -> None:
    _configure_temp_env(monkeypatch, tmp_path)
    with TestClient(app) as client:
        rot1 = client.post("/api/integrations/api-key/rotate")
        assert rot1.status_code == 200
        original_key = rot1.json()["api_key"]
        assert original_key.startswith("wn_")

        create_res = client.post("/api/system/backup/create", json={"preset": "webnut_only"})
        assert create_res.status_code == 200
        zip_bytes = create_res.content

        # Rotate to a different key so restore proves original_key is restored intact
        rot2 = client.post("/api/integrations/api-key/rotate")
        assert rot2.status_code == 200
        assert rot2.json()["api_key"] != original_key

        new_box = SecretBox(tmp_path / "new_int_data")
        orig_box = app.state.secret_box
        app.state.secret_box = new_box
        try:
            restore_res = client.post(
                "/api/system/backup/restore?sections=alerts_and_integrations&reload_nut=false",
                content=zip_bytes,
                headers={"Content-Type": "application/zip"},
            )
            assert restore_res.status_code == 200
            assert restore_res.json()["ok"] is True

            rev = client.get("/api/integrations/api-key/reveal")
            assert rev.status_code == 200
            assert rev.json()["api_key"] == original_key
        finally:
            app.state.secret_box = orig_box
