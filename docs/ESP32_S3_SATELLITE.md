# ESP32-S3 Secure Telemetry Satellite for WebNUT

This document specifies the complete architecture, cryptographic design, firmware layout, and WebNUT backend/UI integration for the **ESP32-S3 Secure Telemetry Satellite**.

## 1. System Architecture & Pairing Flow

The ESP32-S3 runs **no local NUT server**. It acts strictly as an authenticated, end-to-end encrypted telemetry forwarder feeding the central WebNUT server's `RepeaterHub`, which automatically exposes the satellite's UPS across the WebNUT Dashboard, Managed Hosts, Smart NUT Repeater (`:3493`), Alerts, Home Assistant, and Prometheus.

### Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> UNPAIRED_SETUP : Boot (no NVS pairing keys)
    [*] --> PAIRED_ACTIVE : Boot (valid NVS pairing keys)

    UNPAIRED_SETUP --> PAIRED_ACTIVE : POST /api/satellites/pair OK\nSave keys to NVS\nSHUT DOWN HTTP portal & SoftAP
    PAIRED_ACTIVE --> UNPAIRED_SETUP : Verified online `unpair` frame\nOR verified offline `sat_revoked` receipt\nWipe NVS keys & re-enable portal
```

### Pairing & Encrypted Telemetry Sequence

```mermaid
sequenceDiagram
    participant User as Admin Browser
    participant ESP as ESP32-S3 Satellite
    participant WNUT as WebNUT Server

    Note over ESP: UNPAIRED_SETUP (port 80 portal ON)
    User->>WNUT: Create Join Token (Remote Nodes UI)
    WNUT-->>User: wnjt_... (encrypted in DB via SecretBox)
    User->>ESP: Open local setup page, Auto-Discover or enter URL + Join Token
    ESP->>WNUT: GET /api/satellites/discover (auth-exempt probe)
    WNUT-->>ESP: { service: "webnut", satellite_protocol: 1, pair_path, ws_path }

    Note over ESP: Generate ephemeral P-256 (d_dev, Q_dev) + client_nonce (16B)
    ESP->>WNUT: POST /api/satellites/pair { device_id, node_name, Q_dev, client_nonce, join_mac }
    Note over WNUT: Verify HMAC-SHA256(join_token) in constant time<br/>Generate ephemeral P-256 (d_srv, Q_srv) + server_nonce (16B)<br/>Derive k_dev_to_srv, k_srv_to_dev, k_revoke via HKDF-SHA256
    WNUT-->>ESP: { Q_srv, server_nonce, confirm_ct (AES-256-GCM under k_srv_to_dev) }
    Note over ESP: Verify confirm_ct, save keys to NVS,<br/>SHUT DOWN setup webpage & SoftAP

    Note over ESP,WNUT: PAIRED_ACTIVE (WS /ws/satellite)
    ESP->>WNUT: sat_hello { device_id, client_nonce (16B) }
    WNUT-->>ESP: sat_welcome { session_id, server_nonce (16B), confirm (sk_s2d seq=1) }
    ESP->>WNUT: enc { seq=1, hello_ack } (sk_d2s)
    loop Every 3s / 10s
        ESP->>WNUT: enc { seq=N, telemetry / heartbeat }
        WNUT-->>ESP: enc { seq=M, heartbeat_ack / rpc_request }
    end
```

### Server-Controlled Unpairing (Online & Offline)

```mermaid
sequenceDiagram
    participant User as Admin Browser
    participant WNUT as WebNUT Server
    participant ESP as ESP32-S3 Satellite

    User->>WNUT: DELETE /api/repeaters/nodes/{id}
    Note over WNUT: Insert tombstone into satellite_revocations (k_revoke)
    alt Satellite is ONLINE
        WNUT->>ESP: enc { unpair, reason: "removed_by_admin" } (sk_s2d)
        Note over ESP: Verify AES-GCM tag -> wipe NVS -> re-enable portal
        ESP-->>WNUT: enc { unpair_ack } (sk_d2s)
        Note over WNUT: Delete tombstone & node row
    else Satellite is OFFLINE
        Note over WNUT: Keep tombstone in satellite_revocations
        ESP->>WNUT: sat_hello { device_id, fresh client_nonce }
        WNUT-->>ESP: sat_revoked { server_nonce, ct (AES-GCM under k_revoke) }
        Note over ESP: Verify GCM tag bound to fresh client_nonce!<br/>Wipe NVS -> re-enable setup portal
        ESP-->>WNUT: sat_revoked_ack
        Note over WNUT: Delete tombstone
    end
```

---

## 2. Security Design

Application-layer **AES-256-GCM** over WebSocket (`/ws/satellite`) provides full confidentiality, integrity, mutual authentication, and anti-replay **even over plain LAN HTTP/WS**, while also working seamlessly over HTTPS/WSS behind a reverse proxy.

### Hardware-Accelerated Primitives (ESP32-S3 mbedTLS ↔ Python `cryptography`)

| Layer | Algorithm | Notes |
| --- | --- | --- |
| Key Exchange | Ephemeral **ECDH NIST P-256** (`SECP256R1`) | Uncompressed 65B SEC1 public keys; enabled in all ESP-IDF/Arduino builds |
| Pairing Auth | **HMAC-SHA256** | Keyed by out-of-band `wnjt_...` join token; token **never** sent on wire |
| KDF | **RFC 5869 HKDF-SHA256** | Implemented directly over `mbedtls_md_hmac` (no `MBEDTLS_HKDF_C` dependency) |
| AEAD | **AES-256-GCM** | Hardware AES engine on ESP32-S3; 12B deterministic nonces, 16B tag appended |
| Anti-Replay | Strictly monotonic 64-bit `seq` | Per-direction nonce prefix (`D2S\x01` / `S2D\x01`) + AAD binding to `session_id` |

### Exact Domain Separation Strings (Byte-for-Byte Match)

| Purpose | Prefix / Format |
| --- | --- |
| Join MAC Input | `webnut-sat-join-v1\|{device_id}\|{node_name}\|{client_pub_65}{client_nonce_16}` |
| Master Key `k_dev_to_srv` | HKDF info: `webnut-sat-v1\|master-d2s\|{device_id}` |
| Master Key `k_srv_to_dev` | HKDF info: `webnut-sat-v1\|master-s2d\|{device_id}` |
| Master Key `k_revoke` | HKDF info: `webnut-sat-v1\|master-rev\|{device_id}` |
| Pair Confirm Nonce / AAD | `PAIR` + `server_nonce[:8]` / `webnut-sat-v1\|pair-confirm\|{device_id}\|{c_nonce}{s_nonce}` |
| Revocation Nonce / AAD | `RVK1` + `server_nonce[:8]` / `webnut-sat-v1\|revoke\|{device_id}\|{c_nonce}{s_nonce}` |
| Session Key `sk_d2s` | HKDF info: `webnut-sat-v1\|sess-d2s\|{session_id}` |
| Session Key `sk_s2d` | HKDF info: `webnut-sat-v1\|sess-s2d\|{session_id}` |
| Frame Nonce / AAD | (`D2S\x01` or `S2D\x01`) + `be64(seq)` / `webnut-sat-v1\|frame\|{session_id}\|{dir}\|{seq}` |

### Threat Model

| Attack | Mitigation |
| --- | --- |
| LAN sniffing of telemetry/tokens | Plaintext join token never transmitted; all telemetry encrypted with per-session AES-256-GCM keys |
| LAN MITM during pairing | Ephemeral ECDH bound to `HMAC-SHA256(join_token)`; server must return valid `confirm_ct` |
| Spoofed UPS telemetry | Only holder of `k_dev_to_srv` can produce valid `sk_d2s` AES-GCM tags |
| Replay / out-of-order frames | Fresh `client_nonce` + `server_nonce` per session; strictly monotonic `seq` checked on both sides |
| Unauthorized forced unpair | Device ignores disconnects, HTTP 401s, and forged revocations unless GCM tag verifies under `k_revoke` bound to its fresh `client_nonce` |
| Rogue local setup portal | Port 80 HTTP server and SoftAP are torn down immediately after pairing and stay off in `PAIRED_ACTIVE` |

---

## 3. ESP32-S3 Firmware Structure

Located at `firmware/esp32-s3-satellite/`:

- `platformio.ini` — targets `esp32-s3-devkitc-1` with `esp32-s3` (USB-OTG HID + UART Q1) and `esp32-s3-sim` (bench test simulator).
- `include/config.h` — protocol constants, timing intervals, and hardware pins.
- `include/crypto_engine.h` & `src/crypto_engine.cpp` — mbedTLS P-256 ECDH, HMAC-SHA256, HKDF-SHA256, AES-256-GCM, and `SatelliteSessionCipher`.
- `include/storage.h` & `src/storage.cpp` — NVS persistence (`Preferences`) for Wi-Fi, hardware `device_id`, and master keys with zeroizing `clearPairing()`.
- `include/ups_reader.h` & `src/ups_reader.cpp` — native ESP32-S3 USB-OTG HID host + RS-232/UART Megatec/Q1 parser + compile-time simulator.
- `include/setup_portal.h` & `src/setup_portal.cpp` — unpaired-only setup webpage with mDNS + LAN discovery, Wi-Fi config, and pairing trigger.
- `include/satellite_client.h` & `src/satellite_client.cpp` — pairing client, E2EE WebSocket client, telemetry/heartbeat publisher, revocation verifier, and Wake-on-LAN relay.
- `src/main.cpp` — finite state machine (`UNPAIRED_SETUP` ↔ `PAIRED_ACTIVE`).

---

## 4. WebNUT Integration Spec

### Backend Endpoints & WebSocket
- `GET /api/satellites/discover` (auth-exempt) — returns `{ service, instance_name, version, web_port, satellite_protocol, pair_path, ws_path }`.
- `POST /api/satellites/pair` (auth-exempt) — validates `join_mac`, runs P-256 ECDH + HKDF, persists encrypted master keys in `repeater_nodes` (`node_type='esp32_satellite'`), returns `confirm_ct`.
- `WS /ws/satellite` — E2EE WebSocket tunnel handling `sat_hello`, `sat_revoked`, `sat_welcome`, `hello_ack`, encrypted `telemetry`, `heartbeat`, `unpair_ack`, and `rpc_response`.
- `DELETE /api/repeaters/nodes/{id}` (existing, auth-protected) — sends authenticated online `unpair` command and/or records an offline revocation tombstone in `satellite_revocations`.

### Database Schema (Migration v19)
- `repeater_nodes`: added `node_type`, `device_id`, `e2ee_keys_enc`.
- `repeater_join_tokens`: added `token_enc` (SecretBox-encrypted so HMAC verification works without sending plaintext token).
- `satellite_revocations`: `(device_id PRIMARY KEY, node_name, revoke_key_enc, revoked_at)`.
- Backup & Restore automatically includes `satellite_revocations` and re-encrypts `e2ee_keys_enc` and `revoke_key_enc` across instances.

### UI (`Remote Nodes`)
- Displays **ESP32-S3 Satellite** and **AES-256-GCM E2EE** badges plus `Device ID` on paired satellite cards (hiding *Open Node UI* since the local portal is disabled).
- Adds an **ESP32-S3 Satellite (E2EE)** pairing guide tab inside the **Add Repeater Node** join-token modal.
- Clarifies authenticated remote unpairing on the **Unpair & Remove** confirmation dialog.
