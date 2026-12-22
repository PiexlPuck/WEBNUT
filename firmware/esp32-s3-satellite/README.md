# WebNUT ESP32-S3 Secure Telemetry Satellite Firmware

Lightweight ESP32-S3 firmware that reads UPS telemetry over **USB-OTG HID Power Device Class** or **RS-232/UART (Megatec/Q1)** and forwards it securely to a central **WebNUT** server — with **no local NUT server**.

## Key Features
- **Unpaired Setup Portal**: Hosts a lightweight local webpage on port 80 (plus `WebNUT-Setup-XXXX` SoftAP fallback if Wi-Fi is unconfigured) with mDNS/LAN auto-discovery and manual pairing.
- **Automatic Portal Lockdown**: Immediately shuts down the HTTP server and SoftAP the instant pairing succeeds.
- **End-to-End Encryption (E2EE)**: Hardware-accelerated **mbedTLS** P-256 ECDH + HMAC-SHA256 pairing, HKDF-SHA256 per-session keys, and **AES-256-GCM** WebSocket framing (`/ws/satellite`) with strict monotonic anti-replay counters — secure even over plain LAN HTTP/WS.
- **Server-Controlled Unpairing Only**: Only WebNUT can unpair the satellite (via encrypted online `unpair` command or signed offline `sat_revoked` receipt bound to a fresh device nonce). Unauthenticated LAN spoof attempts are rejected.

## Hardware Wiring
- **USB HID UPS (recommended)**: Connect the UPS USB cable to the ESP32-S3 **native USB-OTG port** (USB host mode). Ensure the board supplies 5V VBUS on OTG or use a powered USB hub.
- **RS-232/Serial UPS (Megatec/Q1)**: Connect via a MAX3232 3.3V level shifter to `UPS_UART_RX_PIN` (GPIO18) and `UPS_UART_TX_PIN` (GPIO17) at 2400 baud (`8N1`).

## Build & Flash (PlatformIO)
```bash
cd firmware/esp32-s3-satellite

# Real UPS firmware (USB-OTG HID + UART Q1)
pio run -e esp32-s3 -t upload

# Bench-test simulator (synthetic UPS data, no UPS required)
pio run -e esp32-s3-sim -t upload

# Monitor serial logs
pio device monitor -b 115200
```

## Pairing Flow
1. In **WebNUT → Remote Nodes → Add Repeater Node**, generate a **Join Token**.
2. Switch the modal tab to **ESP32-S3 Satellite (E2EE)**.
3. Connect to the ESP32-S3 setup webpage (either its LAN IP or `http://192.168.4.1` on the `WebNUT-Setup-XXXX` Wi-Fi AP).
4. Click **Auto-Discover WebNUT on LAN** (or enter the Main URL), paste the Join Token, name the satellite, and click **Pair with WebNUT**.
5. The ESP32-S3 shuts down its setup webpage and appears under **Remote Nodes** with `ESP32-S3 Satellite` and `AES-256-GCM E2EE` badges.

See [ESP32_S3_SATELLITE.md](../../docs/ESP32_S3_SATELLITE.md) for the complete architecture, sequence diagrams, and cryptographic specification.
