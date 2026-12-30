#pragma once

#include <stdint.h>

namespace webnut_cfg {

constexpr const char* FW_VERSION = "1.1.0";
constexpr uint8_t PROTOCOL_VERSION = 1;

// Must match backend/app/services/satellite_crypto.py byte-for-byte
constexpr const char* JOIN_MAC_PREFIX     = "webnut-sat-join-v1|";
constexpr const char* MASTER_D2S_PREFIX   = "webnut-sat-v1|master-d2s|";
constexpr const char* MASTER_S2D_PREFIX   = "webnut-sat-v1|master-s2d|";
constexpr const char* MASTER_REV_PREFIX   = "webnut-sat-v1|master-rev|";
constexpr const char* PAIR_CONFIRM_PREFIX = "webnut-sat-v1|pair-confirm|";
constexpr const char* REVOKE_AAD_PREFIX   = "webnut-sat-v1|revoke|";
constexpr const char* SESS_D2S_PREFIX     = "webnut-sat-v1|sess-d2s|";
constexpr const char* SESS_S2D_PREFIX     = "webnut-sat-v1|sess-s2d|";
constexpr const char* FRAME_AAD_PREFIX    = "webnut-sat-v1|frame|";

constexpr const uint8_t PAIR_NONCE_PREFIX[4]   = {'P', 'A', 'I', 'R'};
constexpr const uint8_t REVOKE_NONCE_PREFIX[4] = {'R', 'V', 'K', '1'};
constexpr const uint8_t D2S_NONCE_PREFIX[4]    = {'D', '2', 'S', 0x01};
constexpr const uint8_t S2D_NONCE_PREFIX[4]    = {'S', '2', 'D', 0x01};

// Setup portal / provisioning defaults
constexpr const char* SOFTAP_PREFIX = "WebNUT-Setup-";
constexpr uint16_t SETUP_HTTP_PORT = 80;
constexpr const char* MDNS_SERVICE_TYPE = "webnut";
constexpr const char* MDNS_PROTO = "tcp";

// Timing intervals (milliseconds)
constexpr uint32_t DEFAULT_TELEMETRY_MS = 3000;
constexpr uint32_t DEFAULT_HEARTBEAT_MS = 10000;
constexpr uint32_t RECONNECT_BASE_MS    = 3000;
constexpr uint32_t RECONNECT_MAX_MS     = 30000;
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 15000;
constexpr uint32_t PORTAL_SHUTDOWN_DELAY_MS = 1500;

// Hold BOOT button (GPIO0) for 10 seconds to perform local emergency Wi-Fi/NVS recovery
#ifndef FACTORY_RESET_BTN_PIN
#define FACTORY_RESET_BTN_PIN 0
#endif
constexpr uint32_t FACTORY_RESET_HOLD_MS = 10000;

// Hardware pins (adjust for your ESP32-S3 board)
#ifndef STATUS_LED_PIN
#define STATUS_LED_PIN 2
#endif

// Optional RS-232 / UART Megatec Q1 UPS reader (via MAX3232 level shifter)
#ifndef UPS_UART_RX_PIN
#define UPS_UART_RX_PIN 18
#endif
#ifndef UPS_UART_TX_PIN
#define UPS_UART_TX_PIN 17
#endif
#ifndef UPS_UART_BAUD
#define UPS_UART_BAUD 2400
#endif

constexpr const char* DEFAULT_UPS_NAME = "ups";

// NVS storage namespace
constexpr const char* NVS_NAMESPACE = "webnut_sat";

}  // namespace webnut_cfg
