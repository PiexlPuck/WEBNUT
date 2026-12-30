#include "satellite_client.h"

#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <WiFiUdp.h>
#include <stdio.h>
#include <string.h>

#include "config.h"

namespace webnut_sat {

namespace {

bool parseMacBytes(const String& mac_str, uint8_t out[6]) {
    unsigned int b[6] = {0};
    int n = sscanf(mac_str.c_str(), "%2x:%2x:%2x:%2x:%2x:%2x",
                   &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]);
    if (n != 6) {
        n = sscanf(mac_str.c_str(), "%2x-%2x-%2x-%2x-%2x-%2x",
                   &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]);
    }
    if (n != 6) return false;
    for (int i = 0; i < 6; ++i) out[i] = static_cast<uint8_t>(b[i]);
    return true;
}

}  // namespace

bool SatelliteClient::parseUrl(
    const String& raw_url,
    bool& out_ssl,
    String& out_host,
    uint16_t& out_port,
    String& out_base_path
) {
    String url = raw_url;
    url.trim();
    while (url.endsWith("/")) url.remove(url.length() - 1);

    if (url.startsWith("https://")) {
        out_ssl = true;
        out_port = 443;
        url.remove(0, 8);
    } else if (url.startsWith("http://")) {
        out_ssl = false;
        out_port = 80;
        url.remove(0, 7);
    } else {
        return false;
    }

    int slash = url.indexOf('/');
    String hostport = (slash >= 0) ? url.substring(0, slash) : url;
    out_base_path = (slash >= 0) ? url.substring(slash) : "";

    int colon = hostport.lastIndexOf(':');
    if (colon >= 0) {
        out_host = hostport.substring(0, colon);
        out_port = static_cast<uint16_t>(hostport.substring(colon + 1).toInt());
    } else {
        out_host = hostport;
    }
    return !out_host.isEmpty() && out_port > 0;
}

PairResult SatelliteClient::pairWithServer(
    const String& main_url,
    const String& join_token,
    const String& node_name,
    const String& device_id
) {
    PairResult result;
    String clean_url = main_url;
    clean_url.trim();
    while (clean_url.endsWith("/")) clean_url.remove(clean_url.length() - 1);
    if (!clean_url.startsWith("http://") && !clean_url.startsWith("https://")) {
        result.error = "Main URL must start with http:// or https://";
        return result;
    }

    // 1. Generate ephemeral P-256 keypair + 16-byte nonce
    webnut_crypto::EphemeralP256 ecdh;
    if (!ecdh.generate()) {
        result.error = "Failed to generate P-256 ECDH keypair";
        return result;
    }
    uint8_t client_nonce[webnut_crypto::NONCE_16_LEN];
    webnut_crypto::randomBytes(client_nonce, sizeof(client_nonce));

    // 2. Compute join_mac (plaintext join token NEVER leaves the ESP32-S3)
    uint8_t join_mac[32];
    if (!webnut_crypto::computeJoinMac(
            join_token, device_id, node_name, ecdh.publicKey(), client_nonce, join_mac)) {
        result.error = "Failed to compute pairing HMAC";
        return result;
    }

    JsonDocument req_doc;
    req_doc["device_id"] = device_id;
    req_doc["node_name"] = node_name;
    req_doc["client_pub"] = webnut_crypto::b64Encode(ecdh.publicKey(), webnut_crypto::P256_PUB_LEN);
    req_doc["client_nonce"] = webnut_crypto::b64Encode(client_nonce, sizeof(client_nonce));
    req_doc["join_mac"] = webnut_crypto::b64Encode(join_mac, sizeof(join_mac));
    req_doc["fw_version"] = webnut_cfg::FW_VERSION;
    String req_body;
    serializeJson(req_doc, req_body);

    // 3. POST /api/satellites/pair
    String pair_url = clean_url + "/api/satellites/pair";
    HTTPClient http;
    http.setTimeout(10000);
    WiFiClientSecure tls_client;
    WiFiClient tcp_client;
    bool began = false;
    if (clean_url.startsWith("https://")) {
        // NOTE: Even if HTTPS uses a self-signed cert on LAN, our application-layer
        // P-256 ECDH + HMAC(join_token) + AES-256-GCM provides full MITM resistance.
        tls_client.setInsecure();
        began = http.begin(tls_client, pair_url);
    } else {
        began = http.begin(tcp_client, pair_url);
    }
    if (!began) {
        result.error = "Failed to initialize HTTP client";
        return result;
    }

    http.addHeader("Content-Type", "application/json");
    int code = http.POST(req_body);
    String resp_body = http.getString();
    http.end();

    if (code != 200) {
        JsonDocument err_doc;
        if (deserializeJson(err_doc, resp_body) == DeserializationError::Ok && err_doc["detail"].is<const char*>()) {
            result.error = err_doc["detail"].as<String>();
        } else {
            result.error = "Server returned HTTP " + String(code);
        }
        return result;
    }

    JsonDocument resp_doc;
    if (deserializeJson(resp_doc, resp_body) != DeserializationError::Ok) {
        result.error = "Malformed JSON from pairing server";
        return result;
    }

    String srv_pub_b64 = resp_doc["server_pub"] | "";
    String srv_nonce_b64 = resp_doc["server_nonce"] | "";
    String confirm_ct_b64 = resp_doc["confirm_ct"] | "";

    uint8_t srv_pub[webnut_crypto::P256_PUB_LEN];
    uint8_t srv_nonce[webnut_crypto::NONCE_16_LEN];
    if (!webnut_crypto::b64DecodeExact(srv_pub_b64, srv_pub, sizeof(srv_pub)) ||
        !webnut_crypto::b64DecodeExact(srv_nonce_b64, srv_nonce, sizeof(srv_nonce))) {
        result.error = "Invalid server key or nonce in pairing response";
        return result;
    }

    // 4. Compute ECDH shared secret Z and derive master keys
    uint8_t shared_z[webnut_crypto::P256_SEC_LEN];
    if (!ecdh.computeSharedSecret(srv_pub, shared_z)) {
        result.error = "ECDH shared secret computation failed";
        return result;
    }

    webnut_crypto::MasterKeys master;
    bool derived = webnut_crypto::deriveMasterKeys(
        shared_z, join_token, client_nonce, srv_nonce, device_id, master
    );
    webnut_crypto::secureZero(shared_z, sizeof(shared_z));
    if (!derived) {
        result.error = "HKDF master key derivation failed";
        return result;
    }

    // 5. Verify AES-256-GCM confirmation from server (proves server knows join_token!)
    String confirm_json;
    if (!webnut_crypto::openPairConfirm(
            master.k_srv_to_dev, device_id, client_nonce, srv_nonce, confirm_ct_b64, confirm_json)) {
        master.zeroize();
        result.error = "Server confirmation MAC failed (possible MITM or wrong join token)";
        return result;
    }

    JsonDocument cdoc;
    if (deserializeJson(cdoc, confirm_json) != DeserializationError::Ok) {
        master.zeroize();
        result.error = "Malformed pairing confirmation payload";
        return result;
    }

    result.creds.paired = true;
    result.creds.main_url = clean_url;
    result.creds.node_id = cdoc["node_id"] | 0U;
    result.creds.node_slug = cdoc["node_slug"] | "";
    result.creds.node_name = cdoc["node_name"] | node_name;
    result.creds.telemetry_interval_sec = cdoc["telemetry_interval_sec"] | 3U;
    result.creds.keys = master;
    result.ok = true;
    return result;
}

void SatelliteClient::start(const webnut_storage::PairingCredentials& creds, const String& device_id) {
    stop();
    creds_ = creds;
    device_id_ = device_id;

    bool ssl = false;
    String host, base_path;
    uint16_t port = 0;
    if (!parseUrl(creds_.main_url, ssl, host, port, base_path)) {
        Serial.printf("[SAT] Invalid main_url: %s\n", creds_.main_url.c_str());
        return;
    }
    String ws_path = base_path + "/ws/satellite";

    ws_.onEvent([this](WStype_t t, uint8_t* p, size_t l) { this->onWsEvent(t, p, l); });
    ws_.setReconnectInterval(webnut_cfg::RECONNECT_BASE_MS);
    if (ssl) {
        // Application-layer AES-256-GCM authenticates & encrypts all traffic end-to-end
        ws_.beginSSL(host.c_str(), port, ws_path.c_str());
    } else {
        ws_.begin(host.c_str(), port, ws_path.c_str());
    }

    running_ = true;
    ws_connected_ = false;
    session_ready_ = false;
    telemetry_ms_ = max(1000U, creds_.telemetry_interval_sec * 1000U);
    Serial.printf("[SAT] Connecting E2EE WebSocket to %s://%s:%u%s\n",
                  ssl ? "wss" : "ws", host.c_str(), port, ws_path.c_str());
}

void SatelliteClient::stop() {
    if (running_) {
        ws_.disconnect();
    }
    cipher_.reset();
    running_ = false;
    ws_connected_ = false;
    session_ready_ = false;
}

void SatelliteClient::loop(const webnut_ups::UpsTelemetrySample& ups) {
    if (!running_) return;
    active_driver_ = ups.driver;
    ws_.loop();

    if (!ws_connected_ || !session_ready_) return;
    uint32_t now = millis();
    if (ups.valid && (now - last_telemetry_ms_ >= telemetry_ms_)) {
        last_telemetry_ms_ = now;
        sendTelemetry(ups);
    }
    if (now - last_heartbeat_ms_ >= heartbeat_ms_) {
        last_heartbeat_ms_ = now;
        sendHeartbeat();
    }
}

void SatelliteClient::onWsEvent(WStype_t type, uint8_t* payload, size_t length) {
    switch (type) {
        case WStype_CONNECTED:
            Serial.println("[SAT] WebSocket connected; sending sat_hello");
            ws_connected_ = true;
            session_ready_ = false;
            cipher_.reset();
            sendHello();
            break;

        case WStype_DISCONNECTED:
            Serial.println("[SAT] WebSocket disconnected");
            ws_connected_ = false;
            session_ready_ = false;
            cipher_.reset();
            break;

        case WStype_TEXT:
            if (payload && length > 0) {
                String msg;
                msg.reserve(length + 1);
                for (size_t i = 0; i < length; ++i) msg += static_cast<char>(payload[i]);
                handleTextMessage(msg);
            }
            break;

        default:
            break;
    }
}

void SatelliteClient::sendHello() {
    webnut_crypto::randomBytes(client_nonce_, sizeof(client_nonce_));
    JsonDocument doc;
    doc["type"] = "sat_hello";
    doc["v"] = webnut_cfg::PROTOCOL_VERSION;
    doc["device_id"] = device_id_;
    doc["client_nonce"] = webnut_crypto::b64Encode(client_nonce_, sizeof(client_nonce_));
    doc["fw_version"] = webnut_cfg::FW_VERSION;
    String out;
    serializeJson(doc, out);
    ws_.sendTXT(out);
}

void SatelliteClient::handleTextMessage(const String& text) {
    JsonDocument doc;
    if (deserializeJson(doc, text) != DeserializationError::Ok) {
        return;
    }
    String mtype = doc["type"] | "";

    if (!session_ready_) {
        if (mtype == "sat_revoked") {
            handleRevokedMessage(doc["server_nonce"] | "", doc["ct"] | "");
        } else if (mtype == "sat_welcome") {
            String sid = doc["session_id"] | "";
            String sn = doc["server_nonce"] | "";
            uint64_t seq = doc["confirm"]["seq"] | 0ULL;
            String ct = doc["confirm"]["ct"] | "";
            handleWelcomeMessage(sid, sn, seq, ct);
        }
        return;
    }

    // Active session: reject ANY non-encrypted envelope!
    if (mtype != "enc") {
        Serial.println("[SAT] SECURITY: Ignoring unencrypted frame during active E2EE session");
        return;
    }

    uint64_t seq = doc["seq"] | 0ULL;
    String ct = doc["ct"] | "";
    String plaintext;
    if (!cipher_.openFrame(seq, ct, plaintext)) {
        Serial.println("[SAT] SECURITY: Invalid or replayed encrypted frame; reconnecting");
        ws_.disconnect();
        return;
    }
    handleEncryptedCommand(plaintext);
}

void SatelliteClient::handleRevokedMessage(const String& server_nonce_b64, const String& ct_b64) {
    uint8_t srv_nonce[webnut_crypto::NONCE_16_LEN];
    if (!webnut_crypto::b64DecodeExact(server_nonce_b64, srv_nonce, sizeof(srv_nonce))) {
        Serial.println("[SAT] SECURITY: Malformed revocation nonce ignored");
        return;
    }

    String receipt_json;
    if (!webnut_crypto::openRevocationReceipt(
            creds_.keys.k_revoke, device_id_, client_nonce_, srv_nonce, ct_b64, receipt_json)) {
        // Forged or wrong-server revocation! Refuse to unpair.
        Serial.println("[SAT] SECURITY: Rejected unauthenticated revocation receipt!");
        ws_.disconnect();
        return;
    }

    JsonDocument rdoc;
    if (deserializeJson(rdoc, receipt_json) != DeserializationError::Ok ||
        String(rdoc["action"] | "") != "unpair") {
        Serial.println("[SAT] SECURITY: Invalid revocation payload ignored");
        return;
    }

    Serial.println("[SAT] Verified authenticated offline revocation receipt from WebNUT server!");
    ws_.sendTXT("{\"type\":\"sat_revoked_ack\"}");
    String reason = rdoc["reason"] | "revoked_by_server";
    stop();
    if (on_revoked_) on_revoked_(reason);
}

void SatelliteClient::handleWelcomeMessage(
    const String& session_id,
    const String& server_nonce_b64,
    uint64_t seq,
    const String& ct_b64
) {
    uint8_t srv_nonce[webnut_crypto::NONCE_16_LEN];
    if (session_id.isEmpty() || seq != 1 ||
        !webnut_crypto::b64DecodeExact(server_nonce_b64, srv_nonce, sizeof(srv_nonce))) {
        ws_.disconnect();
        return;
    }

    if (!cipher_.begin(creds_.keys, session_id, client_nonce_, srv_nonce)) {
        ws_.disconnect();
        return;
    }

    String confirm_json;
    if (!cipher_.openFrame(seq, ct_b64, confirm_json)) {
        Serial.println("[SAT] SECURITY: Server welcome_ok authentication failed!");
        cipher_.reset();
        ws_.disconnect();
        return;
    }

    JsonDocument cdoc;
    if (deserializeJson(cdoc, confirm_json) != DeserializationError::Ok ||
        String(cdoc["type"] | "") != "welcome_ok") {
        cipher_.reset();
        ws_.disconnect();
        return;
    }

    heartbeat_ms_ = max(3000U, (cdoc["heartbeat_sec"] | 10U) * 1000U);
    telemetry_ms_ = max(1000U, (cdoc["telemetry_sec"] | 3U) * 1000U);

    JsonDocument ack;
    ack["type"] = "hello_ack";
    ack["fw_version"] = webnut_cfg::FW_VERSION;
    ack["ups_driver"] = active_driver_;
    String ack_str;
    serializeJson(ack, ack_str);
    sendEncryptedJson(ack_str);

    session_ready_ = true;
    last_telemetry_ms_ = 0;
    last_heartbeat_ms_ = millis();
    Serial.printf("[SAT] E2EE session established (session_id=%s)\n", session_id.c_str());
}

void SatelliteClient::handleEncryptedCommand(const String& plaintext_json) {
    JsonDocument doc;
    if (deserializeJson(doc, plaintext_json) != DeserializationError::Ok) {
        return;
    }
    String mtype = doc["type"] | "";

    if (mtype == "heartbeat_ack") {
        return;
    }

    if (mtype == "unpair") {
        String reason = doc["reason"] | "removed_by_admin";
        Serial.printf("[SAT] Verified authenticated online unpair command (%s)\n", reason.c_str());
        sendEncryptedJson("{\"type\":\"unpair_ack\"}");
        stop();
        if (on_revoked_) on_revoked_(reason);
        return;
    }

    if (mtype == "rpc_request") {
        String req_id = doc["id"] | "";
        String action = doc["action"] | "";
        if (action == "send_wol") {
            String mac = doc["params"]["mac_address"] | "";
            String bcast = doc["params"]["subnet_broadcast"] | "255.255.255.255";
            sendWolMagicPacket(mac, bcast);
            JsonDocument resp;
            resp["type"] = "rpc_response";
            resp["id"] = req_id;
            resp["ok"] = true;
            resp["result"]["sent"] = true;
            String out;
            serializeJson(resp, out);
            sendEncryptedJson(out);
        } else {
            JsonDocument resp;
            resp["type"] = "rpc_response";
            resp["id"] = req_id;
            resp["ok"] = false;
            resp["error"] = "Unsupported RPC on ESP32-S3 satellite";
            String out;
            serializeJson(resp, out);
            sendEncryptedJson(out);
        }
    }
}

void SatelliteClient::sendEncryptedJson(const String& plaintext_json) {
    String envelope;
    if (cipher_.sealFrame(plaintext_json, envelope)) {
        ws_.sendTXT(envelope);
    }
}

void SatelliteClient::sendTelemetry(const webnut_ups::UpsTelemetrySample& ups) {
    JsonDocument doc;
    doc["type"] = "telemetry";
    JsonObject u = doc["ups"].to<JsonObject>();
    u["name"] = ups.name;
    u["description"] = ups.description;
    u["status"] = ups.status;
    if (!ups.manufacturer.isEmpty()) u["manufacturer"] = ups.manufacturer;
    if (!ups.model.isEmpty()) u["model"] = ups.model;
    if (!ups.serial.isEmpty()) u["serial"] = ups.serial;
    if (ups.has_battery_charge) u["battery_charge"] = ups.battery_charge;
    if (ups.has_battery_runtime) u["battery_runtime"] = ups.battery_runtime;
    if (ups.has_battery_voltage) u["battery_voltage"] = ups.battery_voltage;
    if (ups.has_ups_load) u["ups_load"] = ups.ups_load;
    if (ups.has_input_voltage) u["input_voltage"] = ups.input_voltage;
    if (ups.has_output_voltage) u["output_voltage"] = ups.output_voltage;
    if (ups.has_realpower_watts) u["realpower_watts"] = ups.realpower_watts;
    u["extra_vars"]["driver.name"] = ups.driver;
    u["extra_vars"]["device.fw"] = webnut_cfg::FW_VERSION;

    String out;
    serializeJson(doc, out);
    sendEncryptedJson(out);
}

void SatelliteClient::sendHeartbeat() {
    JsonDocument doc;
    doc["type"] = "heartbeat";
    doc["ts"] = millis();
    String out;
    serializeJson(doc, out);
    sendEncryptedJson(out);
}

void SatelliteClient::sendWolMagicPacket(const String& mac_str, const String& broadcast_ip) {
    uint8_t mac[6];
    if (!parseMacBytes(mac_str, mac)) return;
    uint8_t pkt[102];
    memset(pkt, 0xFF, 6);
    for (int i = 0; i < 16; ++i) {
        memcpy(pkt + 6 + (i * 6), mac, 6);
    }
    IPAddress target;
    if (!target.fromString(broadcast_ip)) {
        target = IPAddress(255, 255, 255, 255);
    }
    WiFiUDP udp;
    udp.beginPacket(target, 9);
    udp.write(pkt, sizeof(pkt));
    udp.endPacket();
}

}  // namespace webnut_sat
