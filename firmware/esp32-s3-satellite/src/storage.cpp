#include "storage.h"

#include <Preferences.h>
#include <WiFi.h>
#include <string.h>

#include "config.h"

namespace webnut_storage {

void PairingCredentials::clear() {
    paired = false;
    main_url = "";
    node_id = 0;
    node_slug = "";
    node_name = "";
    telemetry_interval_sec = 3;
    keys.zeroize();
}

void SatelliteStorage::begin() {
    // Preferences initializes NVS automatically on open.
    Preferences prefs;
    if (prefs.begin(webnut_cfg::NVS_NAMESPACE, false)) {
        prefs.end();
    }
}

String SatelliteStorage::getDeviceId() {
    uint64_t mac = ESP.getEfuseMac();
    char buf[32];
    snprintf(buf, sizeof(buf), "esp32s3-%012llx", static_cast<unsigned long long>(mac & 0xFFFFFFFFFFFFULL));
    return String(buf);
}

WifiCredentials SatelliteStorage::loadWifi() {
    WifiCredentials creds;
    Preferences prefs;
    if (prefs.begin(webnut_cfg::NVS_NAMESPACE, true)) {
        creds.ssid = prefs.getString("wifi_ssid", "");
        creds.password = prefs.getString("wifi_pass", "");
        prefs.end();
    }
    return creds;
}

bool SatelliteStorage::saveWifi(const String& ssid, const String& password) {
    Preferences prefs;
    if (!prefs.begin(webnut_cfg::NVS_NAMESPACE, false)) {
        return false;
    }
    prefs.putString("wifi_ssid", ssid);
    prefs.putString("wifi_pass", password);
    prefs.end();
    return true;
}

PairingCredentials SatelliteStorage::loadPairing() {
    PairingCredentials creds;
    creds.clear();

    Preferences prefs;
    if (!prefs.begin(webnut_cfg::NVS_NAMESPACE, true)) {
        return creds;
    }
    bool paired = prefs.getBool("paired", false);
    if (!paired) {
        prefs.end();
        return creds;
    }

    size_t len_d2s = prefs.getBytes("k_d2s", creds.keys.k_dev_to_srv, webnut_crypto::KEY_LEN);
    size_t len_s2d = prefs.getBytes("k_s2d", creds.keys.k_srv_to_dev, webnut_crypto::KEY_LEN);
    size_t len_rev = prefs.getBytes("k_rev", creds.keys.k_revoke, webnut_crypto::KEY_LEN);
    if (len_d2s != webnut_crypto::KEY_LEN ||
        len_s2d != webnut_crypto::KEY_LEN ||
        len_rev != webnut_crypto::KEY_LEN) {
        prefs.end();
        creds.clear();
        return creds;
    }

    creds.paired = true;
    creds.main_url = prefs.getString("main_url", "");
    creds.node_id = prefs.getUInt("node_id", 0);
    creds.node_slug = prefs.getString("node_slug", "");
    creds.node_name = prefs.getString("node_name", "");
    creds.telemetry_interval_sec = prefs.getUInt("tel_sec", 3);
    prefs.end();

    if (creds.main_url.isEmpty() || creds.node_slug.isEmpty()) {
        creds.clear();
    }
    return creds;
}

bool SatelliteStorage::savePairing(const PairingCredentials& creds) {
    Preferences prefs;
    if (!prefs.begin(webnut_cfg::NVS_NAMESPACE, false)) {
        return false;
    }
    prefs.putString("main_url", creds.main_url);
    prefs.putUInt("node_id", creds.node_id);
    prefs.putString("node_slug", creds.node_slug);
    prefs.putString("node_name", creds.node_name);
    prefs.putUInt("tel_sec", creds.telemetry_interval_sec);
    prefs.putBytes("k_d2s", creds.keys.k_dev_to_srv, webnut_crypto::KEY_LEN);
    prefs.putBytes("k_s2d", creds.keys.k_srv_to_dev, webnut_crypto::KEY_LEN);
    prefs.putBytes("k_rev", creds.keys.k_revoke, webnut_crypto::KEY_LEN);
    prefs.putBool("paired", true);
    prefs.end();
    return true;
}

bool SatelliteStorage::clearPairing() {
    Preferences prefs;
    if (!prefs.begin(webnut_cfg::NVS_NAMESPACE, false)) {
        return false;
    }
    uint8_t zeros[webnut_crypto::KEY_LEN];
    memset(zeros, 0, sizeof(zeros));
    prefs.putBytes("k_d2s", zeros, sizeof(zeros));
    prefs.putBytes("k_s2d", zeros, sizeof(zeros));
    prefs.putBytes("k_rev", zeros, sizeof(zeros));
    prefs.remove("k_d2s");
    prefs.remove("k_s2d");
    prefs.remove("k_rev");
    prefs.remove("main_url");
    prefs.remove("node_id");
    prefs.remove("node_slug");
    prefs.remove("node_name");
    prefs.remove("tel_sec");
    prefs.putBool("paired", false);
    prefs.end();
    return true;
}

}  // namespace webnut_storage
