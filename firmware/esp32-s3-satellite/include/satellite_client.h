#pragma once

#include <Arduino.h>
#include <WebSocketsClient.h>
#include <functional>

#include "crypto_engine.h"
#include "storage.h"
#include "ups_reader.h"

namespace webnut_sat {

using RevokedCallback = std::function<void(const String& reason)>;

struct PairResult {
    bool ok = false;
    String error;
    webnut_storage::PairingCredentials creds;
};

class SatelliteClient {
public:
    SatelliteClient() = default;

    // Runs MITM-resistant ephemeral P-256 ECDH + HMAC-SHA256 pairing over HTTP/HTTPS
    static PairResult pairWithServer(
        const String& main_url,
        const String& join_token,
        const String& node_name,
        const String& device_id
    );

    void setRevokedCallback(RevokedCallback cb) { on_revoked_ = std::move(cb); }

    void start(const webnut_storage::PairingCredentials& creds, const String& device_id);
    void stop();
    void loop(const webnut_ups::UpsTelemetrySample& ups);

    bool isConnected() const { return ws_connected_ && session_ready_; }
    bool isRunning() const { return running_; }

private:
    static bool parseUrl(
        const String& raw_url, bool& out_ssl, String& out_host, uint16_t& out_port, String& out_base_path
    );

    void onWsEvent(WStype_t type, uint8_t* payload, size_t length);
    void sendHello();
    void handleTextMessage(const String& text);
    void handleRevokedMessage(const String& server_nonce_b64, const String& ct_b64);
    void handleWelcomeMessage(const String& session_id, const String& server_nonce_b64, uint64_t seq, const String& ct_b64);
    void handleEncryptedCommand(const String& plaintext_json);
    void sendEncryptedJson(const String& plaintext_json);
    void sendTelemetry(const webnut_ups::UpsTelemetrySample& ups);
    void sendHeartbeat();
    void sendWolMagicPacket(const String& mac_str, const String& broadcast_ip);

    WebSocketsClient ws_;
    webnut_storage::PairingCredentials creds_;
    String device_id_;
    RevokedCallback on_revoked_;

    webnut_crypto::SatelliteSessionCipher cipher_;
    uint8_t client_nonce_[webnut_crypto::NONCE_16_LEN] = {0};

    bool running_ = false;
    bool ws_connected_ = false;
    bool session_ready_ = false;
    uint32_t heartbeat_ms_ = 10000;
    uint32_t telemetry_ms_ = 3000;
    uint32_t last_telemetry_ms_ = 0;
    uint32_t last_heartbeat_ms_ = 0;
    String active_driver_ = "none";
};

}  // namespace webnut_sat
