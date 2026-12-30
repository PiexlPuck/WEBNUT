#pragma once

#include <Arduino.h>
#include <WebServer.h>
#include <functional>

#include "storage.h"

namespace webnut_portal {

using PairedCallback = std::function<void(const webnut_storage::PairingCredentials& creds)>;
using WifiUpdatedCallback = std::function<void(const String& ssid, const String& password)>;

class SetupPortal {
public:
    SetupPortal() = default;

    void setPairedCallback(PairedCallback cb) { on_paired_ = std::move(cb); }
    void setWifiUpdatedCallback(WifiUpdatedCallback cb) { on_wifi_updated_ = std::move(cb); }

    void start(const String& device_id, bool start_softap);
    void stop();
    void loop();

    bool isRunning() const { return running_; }

private:
    void registerRoutes();
    void handleIndex();
    void handleStatus();
    void handleDiscover();
    void handleSaveWifi();
    void handlePair();

    WebServer* server_ = nullptr;
    String device_id_;
    bool running_ = false;
    bool softap_active_ = false;
    bool mdns_active_ = false;
    bool shutdown_pending_ = false;
    uint32_t shutdown_at_ms_ = 0;
    webnut_storage::PairingCredentials pending_creds_;
    PairedCallback on_paired_;
    WifiUpdatedCallback on_wifi_updated_;
};

}  // namespace webnut_portal
