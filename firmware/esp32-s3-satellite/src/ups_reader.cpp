#include "ups_reader.h"

#include <HardwareSerial.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "config.h"

#ifndef WEBNUT_ENABLE_USB_HID
#define WEBNUT_ENABLE_USB_HID 1
#endif
#ifndef WEBNUT_ENABLE_UART_Q1
#define WEBNUT_ENABLE_UART_Q1 1
#endif
#ifndef WEBNUT_SIMULATE_UPS
#define WEBNUT_SIMULATE_UPS 0
#endif

#if WEBNUT_ENABLE_USB_HID && __has_include("usb/usb_host.h")
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "usb/usb_host.h"
#define WEBNUT_HAS_USB_HOST 1
#else
#define WEBNUT_HAS_USB_HOST 0
#endif

namespace webnut_ups {

#if WEBNUT_ENABLE_UART_Q1
static HardwareSerial g_upsSerial(1);
#endif

#if WEBNUT_HAS_USB_HOST
namespace {

struct UsbHidState {
    bool attached = false;
    uint16_t vid = 0;
    uint16_t pid = 0;
    String manufacturer;
    String product;
    String serial;
    bool has_charge = false;
    float charge = 0.0f;
    bool has_runtime = false;
    float runtime = 0.0f;
    String status = "OL";
    uint32_t last_report_ms = 0;
    usb_host_client_handle_t client = nullptr;
    usb_device_handle_t dev = nullptr;
    uint8_t iface_num = 0;
    uint8_t ep_in = 0;
    uint16_t ep_mps = 64;
    bool iface_claimed = false;
    usb_transfer_t* xfer = nullptr;
};

static UsbHidState g_hid;
static portMUX_TYPE g_hid_mux = portMUX_INITIALIZER_UNLOCKED;

void readUsbString(const usb_str_desc_t* desc, String& out) {
    if (!desc || desc->bLength < 2) return;
    int chars = (desc->bLength - 2) / 2;
    out = "";
    for (int i = 0; i < chars; ++i) {
        uint16_t ch = desc->wData[i];
        if (ch >= 32 && ch < 127) {
            out += static_cast<char>(ch);
        }
    }
}

void hidTransferCallback(usb_transfer_t* xfer) {
    if (xfer->status == USB_TRANSFER_STATUS_COMPLETED && xfer->actual_num_bytes >= 2) {
        // Generic HID interrupt IN report hook for Power Device Class (0x84 / 0x85).
        // Many APC/CyberPower/Eaton units emit report IDs 0x06..0x0C with status bitfields
        // and battery capacity percentages. Vendor-specific report descriptor parsing
        // can be mapped here per VID:PID; we always keep the link alive and flag valid.
        portENTER_CRITICAL(&g_hid_mux);
        g_hid.last_report_ms = millis();
        portEXIT_CRITICAL(&g_hid_mux);
    }
    if (g_hid.attached && g_hid.dev != nullptr) {
        usb_host_transfer_submit(xfer);
    }
}

void openAttachedHidDevice(uint8_t dev_addr) {
    usb_device_handle_t dev = nullptr;
    if (usb_host_device_open(g_hid.client, dev_addr, &dev) != ESP_OK) return;

    const usb_device_desc_t* dev_desc = nullptr;
    if (usb_host_get_device_descriptor(dev, &dev_desc) != ESP_OK || !dev_desc) {
        usb_host_device_close(g_hid.client, dev);
        return;
    }

    const usb_config_desc_t* cfg = nullptr;
    if (usb_host_get_active_config_descriptor(dev, &cfg) != ESP_OK || !cfg) {
        usb_host_device_close(g_hid.client, dev);
        return;
    }

    // Locate a HID interface (class 0x03) with an interrupt IN endpoint
    bool found = false;
    uint8_t iface_num = 0;
    uint8_t ep_in = 0;
    uint16_t ep_mps = 64;
    int offset = 0;
    bool in_hid_iface = false;
    while (offset < cfg->wTotalLength) {
        const uint8_t* p = reinterpret_cast<const uint8_t*>(cfg) + offset;
        uint8_t len = p[0];
        uint8_t dtype = p[1];
        if (len == 0) break;
        if (dtype == USB_B_DESCRIPTOR_TYPE_INTERFACE && len >= 9) {
            const auto* idesc = reinterpret_cast<const usb_intf_desc_t*>(p);
            in_hid_iface = (idesc->bInterfaceClass == 0x03);
            if (in_hid_iface) {
                iface_num = idesc->bInterfaceNumber;
            }
        } else if (dtype == USB_B_DESCRIPTOR_TYPE_ENDPOINT && in_hid_iface && len >= 7) {
            const auto* edesc = reinterpret_cast<const usb_ep_desc_t*>(p);
            if ((edesc->bEndpointAddress & 0x80) &&
                ((edesc->bmAttributes & 0x03) == USB_BM_ATTRIBUTES_XFER_INT)) {
                ep_in = edesc->bEndpointAddress;
                ep_mps = edesc->wMaxPacketSize;
                found = true;
                break;
            }
        }
        offset += len;
    }

    if (!found) {
        usb_host_device_close(g_hid.client, dev);
        return;
    }

    if (usb_host_interface_claim(g_hid.client, dev, iface_num, 0) != ESP_OK) {
        usb_host_device_close(g_hid.client, dev);
        return;
    }

    usb_device_info_t info;
    String mfr, prod, ser;
    if (usb_host_device_info(dev, &info) == ESP_OK) {
        readUsbString(info.str_desc_manufacturer, mfr);
        readUsbString(info.str_desc_product, prod);
        readUsbString(info.str_desc_serial_num, ser);
    }

    portENTER_CRITICAL(&g_hid_mux);
    g_hid.dev = dev;
    g_hid.iface_num = iface_num;
    g_hid.ep_in = ep_in;
    g_hid.ep_mps = ep_mps;
    g_hid.iface_claimed = true;
    g_hid.vid = dev_desc->idVendor;
    g_hid.pid = dev_desc->idProduct;
    g_hid.manufacturer = mfr;
    g_hid.product = prod;
    g_hid.serial = ser;
    g_hid.attached = true;
    g_hid.last_report_ms = millis();
    portEXIT_CRITICAL(&g_hid_mux);

    usb_transfer_t* xfer = nullptr;
    if (usb_host_transfer_alloc(ep_mps, 0, &xfer) == ESP_OK && xfer) {
        xfer->device_handle = dev;
        xfer->bEndpointAddress = ep_in;
        xfer->callback = hidTransferCallback;
        xfer->num_bytes = ep_mps;
        g_hid.xfer = xfer;
        usb_host_transfer_submit(xfer);
    }

    Serial.printf("[USB-HID] Attached UPS %04x:%04x (%s %s)\n",
                  dev_desc->idVendor, dev_desc->idProduct, mfr.c_str(), prod.c_str());
}

void closeHidDevice() {
    if (g_hid.xfer) {
        usb_host_transfer_free(g_hid.xfer);
        g_hid.xfer = nullptr;
    }
    if (g_hid.dev && g_hid.iface_claimed) {
        usb_host_interface_release(g_hid.client, g_hid.dev, g_hid.iface_num);
        g_hid.iface_claimed = false;
    }
    if (g_hid.dev) {
        usb_host_device_close(g_hid.client, g_hid.dev);
        g_hid.dev = nullptr;
    }
    portENTER_CRITICAL(&g_hid_mux);
    g_hid.attached = false;
    portEXIT_CRITICAL(&g_hid_mux);
    Serial.println("[USB-HID] UPS detached");
}

void usbClientEventCb(const usb_host_client_event_msg_t* event_msg, void* /*arg*/) {
    if (event_msg->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
        openAttachedHidDevice(event_msg->new_dev.address);
    } else if (event_msg->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        closeHidDevice();
    }
}

void usbHostDaemonTask(void* /*arg*/) {
    while (true) {
        uint32_t event_flags = 0;
        usb_host_lib_handle_events(portMAX_DELAY, &event_flags);
        if (event_flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) {
            usb_host_device_free_all();
        }
    }
}

void usbHostClientTask(void* /*arg*/) {
    usb_host_client_config_t cfg = {
        .is_synchronous = false,
        .max_num_event_msg = 5,
        .async = {
            .client_event_callback = usbClientEventCb,
            .callback_arg = nullptr,
        },
    };
    if (usb_host_client_register(&cfg, &g_hid.client) != ESP_OK) {
        vTaskDelete(nullptr);
        return;
    }
    while (true) {
        usb_host_client_handle_events(g_hid.client, portMAX_DELAY);
    }
}

}  // namespace
#endif

void UpsReader::begin() {
    sample_.name = webnut_cfg::DEFAULT_UPS_NAME;
    sample_.description = "ESP32-S3 Satellite UPS";

#if WEBNUT_SIMULATE_UPS
    active_driver_ = "simulated";
    Serial.println("[UPS] Running in simulated bench-test mode (WEBNUT_SIMULATE_UPS=1)");
    return;
#endif

#if WEBNUT_ENABLE_UART_Q1
    g_upsSerial.begin(
        webnut_cfg::UPS_UART_BAUD,
        SERIAL_8N1,
        webnut_cfg::UPS_UART_RX_PIN,
        webnut_cfg::UPS_UART_TX_PIN
    );
    Serial.printf("[UPS] UART Megatec/Q1 enabled (RX=%d TX=%d @ %u baud)\n",
                  webnut_cfg::UPS_UART_RX_PIN, webnut_cfg::UPS_UART_TX_PIN, webnut_cfg::UPS_UART_BAUD);
#endif

#if WEBNUT_HAS_USB_HOST
    usb_host_config_t host_cfg = {
        .skip_phy_setup = false,
        .intr_flags = ESP_INTR_FLAG_LEVEL1,
    };
    if (usb_host_install(&host_cfg) == ESP_OK) {
        xTaskCreatePinnedToCore(usbHostDaemonTask, "usb_daemon", 4096, nullptr, 5, nullptr, 0);
        xTaskCreatePinnedToCore(usbHostClientTask, "usb_client", 4096, nullptr, 5, nullptr, 0);
        Serial.println("[UPS] ESP32-S3 native USB-OTG HID host initialized");
    } else {
        Serial.println("[UPS] USB Host init skipped/failed; UART fallback active");
    }
#endif
}

bool UpsReader::pollUartQ1() {
#if !WEBNUT_ENABLE_UART_Q1
    return false;
#else
    while (g_upsSerial.available()) g_upsSerial.read();
    g_upsSerial.print("Q1\r");
    uint32_t start = millis();
    String line;
    while (millis() - start < 500) {
        while (g_upsSerial.available()) {
            char c = static_cast<char>(g_upsSerial.read());
            if (c == '\r' || c == '\n') {
                if (line.length() > 20) break;
            } else {
                line += c;
            }
        }
        if (line.startsWith("(") && line.length() >= 40) break;
    }

    // Standard Megatec/Q1 response format:
    // (MMM.M NNN.N PPP.P QQQ RR.R S.SS TT.T b7b6b5b4b3b2b1b0
    if (!line.startsWith("(") || line.length() < 40) {
        return false;
    }

    float in_v = 0, fault_v = 0, out_v = 0, load_pct = 0, freq = 0, batt_v = 0, temp_c = 0;
    char flags[16] = {0};
    int parsed = sscanf(
        line.c_str() + 1,
        "%f %f %f %f %f %f %f %15s",
        &in_v, &fault_v, &out_v, &load_pct, &freq, &batt_v, &temp_c, flags
    );
    if (parsed < 8) {
        return false;
    }
    (void)fault_v;
    (void)freq;
    (void)temp_c;

    bool utility_fail = (flags[0] == '1');
    bool batt_low = (flags[1] == '1');

    sample_.valid = true;
    sample_.driver = "uart_q1";
    active_driver_ = "uart_q1";
    sample_.name = webnut_cfg::DEFAULT_UPS_NAME;
    sample_.description = "UART Megatec/Q1 UPS";
    sample_.status = utility_fail ? (batt_low ? "OB LB" : "OB") : "OL";

    sample_.has_input_voltage = true;
    sample_.input_voltage = in_v;
    sample_.has_output_voltage = true;
    sample_.output_voltage = out_v;
    sample_.has_ups_load = true;
    sample_.ups_load = load_pct;
    sample_.has_battery_voltage = true;
    sample_.battery_voltage = batt_v;

    // Rough 12V lead-acid percentage estimate if UPS Q1 omits battery.charge
    float est_pct = ((batt_v - 10.8f) / (13.6f - 10.8f)) * 100.0f;
    if (est_pct < 0.0f) est_pct = 0.0f;
    if (est_pct > 100.0f) est_pct = 100.0f;
    sample_.has_battery_charge = true;
    sample_.battery_charge = roundf(est_pct);
    return true;
#endif
}

void UpsReader::updateSimulated() {
    float t = static_cast<float>(millis()) / 1000.0f;
    sample_.valid = true;
    sample_.driver = "simulated";
    active_driver_ = "simulated";
    sample_.name = webnut_cfg::DEFAULT_UPS_NAME;
    sample_.description = "ESP32-S3 Simulated Bench UPS";
    sample_.manufacturer = "WebNUT-Sim";
    sample_.model = "ESP32-S3-HID-Sim";
    sample_.serial = "SIM0001";
    sample_.status = "OL";
    sample_.has_battery_charge = true;
    sample_.battery_charge = 100.0f;
    sample_.has_battery_runtime = true;
    sample_.battery_runtime = 2400.0f;
    sample_.has_battery_voltage = true;
    sample_.battery_voltage = 13.5f;
    sample_.has_ups_load = true;
    sample_.ups_load = 18.0f + 4.0f * sinf(t * 0.2f);
    sample_.has_input_voltage = true;
    sample_.input_voltage = 120.5f + 0.5f * sinf(t * 0.1f);
    sample_.has_output_voltage = true;
    sample_.output_voltage = 120.0f;
    sample_.has_realpower_watts = true;
    sample_.realpower_watts = 145.0f + 20.0f * sinf(t * 0.2f);
}

void UpsReader::loop() {
    uint32_t now = millis();
    if (now - last_poll_ms_ < 1000) return;
    last_poll_ms_ = now;

#if WEBNUT_SIMULATE_UPS
    updateSimulated();
    return;
#endif

#if WEBNUT_HAS_USB_HOST
    bool hid_attached = false;
    portENTER_CRITICAL(&g_hid_mux);
    hid_attached = g_hid.attached;
    if (hid_attached) {
        sample_.valid = true;
        sample_.driver = "usb_hid";
        active_driver_ = "usb_hid";
        sample_.manufacturer = g_hid.manufacturer;
        sample_.model = g_hid.product;
        sample_.serial = g_hid.serial;
        sample_.description = g_hid.product.isEmpty() ? "USB HID UPS" : g_hid.product;
        sample_.status = g_hid.status;
        if (g_hid.has_charge) {
            sample_.has_battery_charge = true;
            sample_.battery_charge = g_hid.charge;
        }
        if (g_hid.has_runtime) {
            sample_.has_battery_runtime = true;
            sample_.battery_runtime = g_hid.runtime;
        }
    }
    portEXIT_CRITICAL(&g_hid_mux);
    if (hid_attached) return;
#endif

    if (!pollUartQ1()) {
        sample_.valid = false;
        sample_.status = "NOCOMM";
        active_driver_ = "none";
    }
}

}  // namespace webnut_ups
