#include <Arduino.h>
#include <WiFi.h>

#include "config.h"
#include "satellite_client.h"
#include "setup_portal.h"
#include "storage.h"
#include "ups_reader.h"

namespace {

enum class SatelliteState {
    UNPAIRED_SETUP,
    PAIRED_ACTIVE,
};

SatelliteState g_state = SatelliteState::UNPAIRED_SETUP;
webnut_storage::SatelliteStorage g_storage;
webnut_storage::PairingCredentials g_pairing;
webnut_ups::UpsReader g_ups;
webnut_portal::SetupPortal g_portal;
webnut_sat::SatelliteClient g_client;
String g_device_id;

uint32_t g_last_led_ms = 0;
bool g_led_on = false;
uint32_t g_last_wifi_retry_ms = 0;
uint32_t g_reset_btn_pressed_at_ms = 0;
bool g_reset_btn_armed = false;

void connectWifiIfConfigured() {
    auto wifi = g_storage.loadWifi();
    if (!wifi.configured()) {
        Serial.println("[WIFI] No SSID stored; waiting for provisioning via SoftAP");
        return;
    }
    WiFi.mode(WIFI_STA);
    WiFi.begin(wifi.ssid.c_str(), wifi.password.c_str());
    Serial.printf("[WIFI] Connecting to %s", wifi.ssid.c_str());
    uint32_t start = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - start < webnut_cfg::WIFI_CONNECT_TIMEOUT_MS) {
        delay(250);
        Serial.print(".");
    }
    Serial.println();
    if (WiFi.status() == WL_CONNECTED) {
        Serial.printf("[WIFI] Connected! IP: %s\n", WiFi.localIP().toString().c_str());
    } else {
        Serial.println("[WIFI] Connection timed out");
    }
}

void enterUnpairedSetup(bool start_softap) {
    g_client.stop();
    g_state = SatelliteState::UNPAIRED_SETUP;
    Serial.println("[FSM] Entering STATE_UNPAIRED_SETUP -> Enabling local setup webpage");
    g_portal.start(g_device_id, start_softap);
}

void enterPairedActive(const webnut_storage::PairingCredentials& creds) {
    // Guarantee local setup webpage and SoftAP are COMPLETELY shut down
    g_portal.stop();
    g_pairing = creds;
    g_storage.savePairing(g_pairing);
    g_state = SatelliteState::PAIRED_ACTIVE;
    Serial.printf("[FSM] Entering STATE_PAIRED_ACTIVE -> Setup portal OFF, E2EE WS starting (%s)\n",
                  g_pairing.main_url.c_str());
    g_client.start(g_pairing, g_device_id);
}

void handleAuthenticatedRevocation(const String& reason) {
    Serial.printf("[FSM] Authenticated server revocation received (%s) -> wiping NVS keys\n",
                  reason.c_str());
    g_pairing.clear();
    g_storage.clearPairing();
    // Re-enable local setup webpage automatically so the device can be paired again
    enterUnpairedSetup(WiFi.status() != WL_CONNECTED);
}

void updateStatusLed() {
    uint32_t now = millis();
    uint32_t interval_ms = 200;
    if (g_state == SatelliteState::UNPAIRED_SETUP) {
        interval_ms = 1000;  // Slow blink: waiting in setup mode
    } else if (g_client.isConnected()) {
        digitalWrite(STATUS_LED_PIN, HIGH);  // Solid ON: paired & E2EE connected
        return;
    } else {
        interval_ms = 250;  // Fast blink: paired, reconnecting
    }

    if (now - g_last_led_ms >= interval_ms) {
        g_last_led_ms = now;
        g_led_on = !g_led_on;
        digitalWrite(STATUS_LED_PIN, g_led_on ? HIGH : LOW);
    }
}

void checkPhysicalFactoryResetButton() {
    // Only arm after BOOT button has been observed released (HIGH) post-boot
    int state = digitalRead(FACTORY_RESET_BTN_PIN);
    if (state == HIGH) {
        g_reset_btn_armed = true;
        g_reset_btn_pressed_at_ms = 0;
        return;
    }
    if (!g_reset_btn_armed) return;
    uint32_t now = millis();
    if (g_reset_btn_pressed_at_ms == 0) {
        g_reset_btn_pressed_at_ms = now;
        Serial.println("[RECOVERY] BOOT button held — keep holding 10s to reset pairing & open Setup Portal...");
        return;
    }
    if (now - g_reset_btn_pressed_at_ms >= webnut_cfg::FACTORY_RESET_HOLD_MS) {
        g_reset_btn_pressed_at_ms = 0;
        g_reset_btn_armed = false;
        Serial.println("[RECOVERY] 10s physical BOOT hold confirmed -> clearing pairing & starting Setup SoftAP");
        g_pairing.clear();
        g_storage.clearPairing();
        enterUnpairedSetup(true);
    }
}

}  // namespace

void setup() {
    Serial.begin(115200);
    delay(400);
    pinMode(STATUS_LED_PIN, OUTPUT);
    pinMode(FACTORY_RESET_BTN_PIN, INPUT_PULLUP);
    digitalWrite(STATUS_LED_PIN, LOW);

    g_storage.begin();
    g_device_id = g_storage.getDeviceId();
    Serial.printf("\n=== WebNUT ESP32-S3 Secure Telemetry Satellite v%s ===\n", webnut_cfg::FW_VERSION);
    Serial.printf("Device ID: %s\n", g_device_id.c_str());

    g_ups.begin();

    g_portal.setWifiUpdatedCallback([](const String& ssid, const String& pass) {
        g_storage.saveWifi(ssid, pass);
        WiFi.begin(ssid.c_str(), pass.c_str());
    });
    g_portal.setPairedCallback([](const webnut_storage::PairingCredentials& creds) {
        enterPairedActive(creds);
    });
    g_client.setRevokedCallback([](const String& reason) {
        handleAuthenticatedRevocation(reason);
    });

    connectWifiIfConfigured();

    webnut_storage::PairingCredentials saved = g_storage.loadPairing();
    if (saved.paired) {
        // Strictly paired: NEVER start the local setup webpage!
        g_pairing = saved;
        g_state = SatelliteState::PAIRED_ACTIVE;
        Serial.printf("[FSM] Restored NVS pairing for '%s' (%s) -> Setup portal stays DISABLED\n",
                      g_pairing.node_name.c_str(), g_pairing.main_url.c_str());
        g_client.start(g_pairing, g_device_id);
    } else {
        enterUnpairedSetup(WiFi.status() != WL_CONNECTED);
    }
}

void loop() {
    checkPhysicalFactoryResetButton();
    g_ups.loop();
    updateStatusLed();

    if (g_state == SatelliteState::UNPAIRED_SETUP) {
        g_portal.loop();
        return;
    }

    // PAIRED_ACTIVE: keep Wi-Fi alive and run E2EE satellite client
    if (WiFi.status() != WL_CONNECTED) {
        uint32_t now = millis();
        if (now - g_last_wifi_retry_ms >= 10000) {
            g_last_wifi_retry_ms = now;
            auto wifi = g_storage.loadWifi();
            if (wifi.configured()) {
                Serial.println("[WIFI] Reconnecting...");
                WiFi.begin(wifi.ssid.c_str(), wifi.password.c_str());
            }
        }
    }

    g_client.loop(g_ups.latest());
}
