#pragma once

#include <Arduino.h>
#include <stdint.h>

#include "crypto_engine.h"

namespace webnut_storage {

struct WifiCredentials {
    String ssid;
    String password;
    bool configured() const { return !ssid.isEmpty(); }
};

struct PairingCredentials {
    bool paired = false;
    String main_url;
    uint32_t node_id = 0;
    String node_slug;
    String node_name;
    uint32_t telemetry_interval_sec = 3;
    webnut_crypto::MasterKeys keys;

    void clear();
};

class SatelliteStorage {
public:
    void begin();

    // Stable hardware-derived device ID (e.g., "esp32s3-a1b2c3d4e5f6")
    String getDeviceId();

    WifiCredentials loadWifi();
    bool saveWifi(const String& ssid, const String& password);

    PairingCredentials loadPairing();
    bool savePairing(const PairingCredentials& creds);

    // Securely wipes pairing keys and marks device unpaired (keeps Wi-Fi credentials)
    bool clearPairing();
};

}  // namespace webnut_storage
