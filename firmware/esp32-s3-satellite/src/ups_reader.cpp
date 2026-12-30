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

enum class HidFieldKind : uint8_t {
    REMAINING_CAPACITY = 0,
    RUNTIME_TO_EMPTY,
    AC_PRESENT,
    DISCHARGING,
    CHARGING,
    BELOW_CAPACITY_LIMIT,
    PERCENT_LOAD,
    COUNT
};

struct HidFieldMapping {
    bool found = false;
    bool is_feature = false;
    uint8_t report_id = 0;
    uint16_t bit_offset = 0;
    uint8_t bit_size = 0;
};

// Pure POD shared state so portENTER_CRITICAL never touches heap allocators.
struct UsbHidSharedPod {
    bool attached = false;
    uint16_t vid = 0;
    uint16_t pid = 0;
    char manufacturer[64] = {0};
    char product[64] = {0};
    char serial[64] = {0};
    char status[20] = "OL";
    bool has_charge = false;
    float charge = 0.0f;
    bool has_runtime = false;
    float runtime = 0.0f;
    bool has_load = false;
    float load = 0.0f;
    bool ac_present = true;
    bool discharging = false;
    bool charging = false;
    bool low_battery = false;
    uint32_t last_report_ms = 0;
};

struct UsbHidRuntime {
    usb_host_client_handle_t client = nullptr;
    usb_device_handle_t dev = nullptr;
    uint8_t iface_num = 0;
    uint8_t ep_in = 0;
    uint16_t ep_mps = 64;
    uint16_t hid_report_desc_len = 0;
    bool iface_claimed = false;
    volatile bool closing = false;
    volatile bool xfer_in_flight = false;
    volatile bool ctrl_in_flight = false;
    usb_transfer_t* xfer = nullptr;
    usb_transfer_t* ctrl_xfer = nullptr;
    HidFieldMapping fields[static_cast<size_t>(HidFieldKind::COUNT)];
    uint8_t poll_index = 0;
    uint32_t last_ctrl_poll_ms = 0;
};

static UsbHidSharedPod g_hid_pod;
static UsbHidRuntime g_hid_rt;
static portMUX_TYPE g_hid_mux = portMUX_INITIALIZER_UNLOCKED;

void readUsbStringToBuf(const usb_str_desc_t* desc, char* out, size_t cap) {
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (!desc || desc->bLength < 2) return;
    int chars = (desc->bLength - 2) / 2;
    size_t pos = 0;
    for (int i = 0; i < chars && pos + 1 < cap; ++i) {
        uint16_t ch = desc->wData[i];
        if (ch >= 32 && ch < 127) {
            out[pos++] = static_cast<char>(ch);
        }
    }
    out[pos] = '\0';
}

uint32_t extractBitsLE(const uint8_t* data, size_t data_len, uint16_t bit_offset, uint8_t bit_size) {
    if (bit_size == 0 || bit_size > 32) return 0;
    uint32_t val = 0;
    for (uint8_t i = 0; i < bit_size; ++i) {
        size_t bit_idx = static_cast<size_t>(bit_offset) + i;
        size_t byte_idx = bit_idx >> 3;
        if (byte_idx >= data_len) break;
        if ((data[byte_idx] >> (bit_idx & 7)) & 1U) {
            val |= (1UL << i);
        }
    }
    return val;
}

void recomputeStatusTokensLocked() {
    bool on_batt = g_hid_pod.discharging || !g_hid_pod.ac_present;
    if (on_batt && g_hid_pod.low_battery) {
        strncpy(g_hid_pod.status, "OB LB", sizeof(g_hid_pod.status) - 1);
    } else if (on_batt) {
        strncpy(g_hid_pod.status, "OB", sizeof(g_hid_pod.status) - 1);
    } else if (g_hid_pod.charging) {
        strncpy(g_hid_pod.status, "OL CHRG", sizeof(g_hid_pod.status) - 1);
    } else {
        strncpy(g_hid_pod.status, "OL", sizeof(g_hid_pod.status) - 1);
    }
    g_hid_pod.status[sizeof(g_hid_pod.status) - 1] = '\0';
}

void decodeHidReportPayload(const uint8_t* buf, size_t len, bool is_feature) {
    if (!buf || len == 0) return;

    bool uses_report_ids = false;
    for (size_t i = 0; i < static_cast<size_t>(HidFieldKind::COUNT); ++i) {
        if (g_hid_rt.fields[i].found && g_hid_rt.fields[i].report_id != 0) {
            uses_report_ids = true;
            break;
        }
    }

    uint8_t report_id = uses_report_ids ? buf[0] : 0;
    const uint8_t* payload = uses_report_ids ? (buf + 1) : buf;
    size_t payload_len = uses_report_ids ? (len > 0 ? len - 1 : 0) : len;
    if (payload_len == 0) return;

    bool matched_any = false;
    portENTER_CRITICAL(&g_hid_mux);
    for (size_t idx = 0; idx < static_cast<size_t>(HidFieldKind::COUNT); ++idx) {
        const auto& m = g_hid_rt.fields[idx];
        if (!m.found || m.report_id != report_id) continue;
        // Accept matching report ID from either Interrupt IN or Feature GET_REPORT
        (void)is_feature;
        if ((static_cast<size_t>(m.bit_offset) + m.bit_size) > (payload_len * 8)) continue;

        uint32_t raw = extractBitsLE(payload, payload_len, m.bit_offset, m.bit_size);
        matched_any = true;
        switch (static_cast<HidFieldKind>(idx)) {
            case HidFieldKind::REMAINING_CAPACITY:
                if (raw <= 100) {
                    g_hid_pod.has_charge = true;
                    g_hid_pod.charge = static_cast<float>(raw);
                }
                break;
            case HidFieldKind::RUNTIME_TO_EMPTY:
                g_hid_pod.has_runtime = true;
                g_hid_pod.runtime = static_cast<float>(raw);
                break;
            case HidFieldKind::AC_PRESENT:
                g_hid_pod.ac_present = (raw != 0);
                break;
            case HidFieldKind::DISCHARGING:
                g_hid_pod.discharging = (raw != 0);
                break;
            case HidFieldKind::CHARGING:
                g_hid_pod.charging = (raw != 0);
                break;
            case HidFieldKind::BELOW_CAPACITY_LIMIT:
                g_hid_pod.low_battery = (raw != 0);
                break;
            case HidFieldKind::PERCENT_LOAD:
                if (raw <= 200) {
                    g_hid_pod.has_load = true;
                    g_hid_pod.load = static_cast<float>(raw);
                }
                break;
            default:
                break;
        }
    }
    if (matched_any) {
        recomputeStatusTokensLocked();
        g_hid_pod.last_report_ms = millis();
    }
    portEXIT_CRITICAL(&g_hid_mux);
}

// Lightweight USB HID Report Descriptor parser for Power Device (0x84) & Battery System (0x85)
void parseHidReportDescriptor(const uint8_t* desc, size_t len) {
    memset(g_hid_rt.fields, 0, sizeof(g_hid_rt.fields));
    uint16_t usage_page = 0;
    uint8_t report_id = 0;
    uint16_t report_size = 0;
    uint16_t report_count = 0;

    // Track current bit cursor per (is_feature, report_id)
    uint16_t in_bits[256] = {0};
    uint16_t feat_bits[256] = {0};
    uint16_t usages[32] = {0};
    size_t usage_cnt = 0;

    size_t i = 0;
    while (i < len) {
        uint8_t prefix = desc[i++];
        if (prefix == 0xFE) {
            if (i + 2 > len) break;
            uint8_t data_len = desc[i];
            i += 2 + data_len;
            continue;
        }
        uint8_t b_size = prefix & 0x03;
        if (b_size == 3) b_size = 4;
        uint8_t b_type = (prefix >> 2) & 0x03;
        uint8_t b_tag = (prefix >> 4) & 0x0F;
        if (i + b_size > len) break;

        uint32_t val = 0;
        for (uint8_t k = 0; k < b_size; ++k) {
            val |= (static_cast<uint32_t>(desc[i + k]) << (8 * k));
        }
        i += b_size;

        if (b_type == 1) {  // Global
            if (b_tag == 0) usage_page = static_cast<uint16_t>(val);
            else if (b_tag == 7) report_size = static_cast<uint16_t>(val);
            else if (b_tag == 8) report_id = static_cast<uint8_t>(val);
            else if (b_tag == 9) report_count = static_cast<uint16_t>(val);
        } else if (b_type == 2) {  // Local
            if (b_tag == 0 && usage_cnt < 32) {
                usages[usage_cnt++] = static_cast<uint16_t>(val);
            }
        } else if (b_type == 0) {  // Main
            if (b_tag == 8 || b_tag == 11) {  // Input (8) or Feature (11)
                bool is_feat = (b_tag == 11);
                uint16_t& cursor = is_feat ? feat_bits[report_id] : in_bits[report_id];
                bool is_const = (val & 0x01) != 0;
                if (!is_const && report_size > 0 && report_size <= 32) {
                    for (uint16_t c = 0; c < report_count; ++c) {
                        uint16_t u = (c < usage_cnt) ? usages[c] : (usage_cnt > 0 ? usages[usage_cnt - 1] : 0);
                        int target = -1;
                        if (usage_page == 0x85) {
                            if (u == 0x66) target = static_cast<int>(HidFieldKind::REMAINING_CAPACITY);
                            else if (u == 0x68) target = static_cast<int>(HidFieldKind::RUNTIME_TO_EMPTY);
                            else if (u == 0xD0) target = static_cast<int>(HidFieldKind::AC_PRESENT);
                            else if (u == 0x45) target = static_cast<int>(HidFieldKind::DISCHARGING);
                            else if (u == 0x44) target = static_cast<int>(HidFieldKind::CHARGING);
                            else if (u == 0x42) target = static_cast<int>(HidFieldKind::BELOW_CAPACITY_LIMIT);
                        } else if (usage_page == 0x84) {
                            if (u == 0x35) target = static_cast<int>(HidFieldKind::PERCENT_LOAD);
                        }
                        if (target >= 0) {
                            auto& slot = g_hid_rt.fields[target];
                            // Prefer Input mappings, or fill unmapped slots with Feature mappings
                            if (!slot.found || (slot.is_feature && !is_feat)) {
                                slot.found = true;
                                slot.is_feature = is_feat;
                                slot.report_id = report_id;
                                slot.bit_offset = static_cast<uint16_t>(cursor + c * report_size);
                                slot.bit_size = static_cast<uint8_t>(report_size);
                            }
                        }
                    }
                }
                cursor = static_cast<uint16_t>(cursor + report_size * report_count);
            }
            usage_cnt = 0;
        }
    }

    int mapped = 0;
    for (const auto& f : g_hid_rt.fields) {
        if (f.found) mapped++;
    }
    Serial.printf("[USB-HID] Parsed report descriptor (%u bytes): mapped %d/7 UPS usages\n",
                  static_cast<unsigned>(len), mapped);
}

void cleanupClosedDeviceIfIdle() {
    if (!g_hid_rt.closing || g_hid_rt.xfer_in_flight || g_hid_rt.ctrl_in_flight) {
        return;
    }
    if (g_hid_rt.xfer) {
        usb_host_transfer_free(g_hid_rt.xfer);
        g_hid_rt.xfer = nullptr;
    }
    if (g_hid_rt.ctrl_xfer) {
        usb_host_transfer_free(g_hid_rt.ctrl_xfer);
        g_hid_rt.ctrl_xfer = nullptr;
    }
    if (g_hid_rt.dev && g_hid_rt.iface_claimed) {
        usb_host_interface_release(g_hid_rt.client, g_hid_rt.dev, g_hid_rt.iface_num);
        g_hid_rt.iface_claimed = false;
    }
    if (g_hid_rt.dev) {
        usb_host_device_close(g_hid_rt.client, g_hid_rt.dev);
        g_hid_rt.dev = nullptr;
    }
    g_hid_rt.closing = false;
    Serial.println("[USB-HID] UPS detached cleanly");
}

void hidInterruptCallback(usb_transfer_t* xfer) {
    g_hid_rt.xfer_in_flight = false;
    if (!g_hid_rt.closing &&
        xfer->status == USB_TRANSFER_STATUS_COMPLETED &&
        xfer->actual_num_bytes >= 1) {
        decodeHidReportPayload(xfer->data_buffer, static_cast<size_t>(xfer->actual_num_bytes), false);
    }
    if (!g_hid_rt.closing && g_hid_rt.dev != nullptr) {
        if (usb_host_transfer_submit(xfer) == ESP_OK) {
            g_hid_rt.xfer_in_flight = true;
            return;
        }
    }
    cleanupClosedDeviceIfIdle();
}

static volatile bool g_desc_fetch_done = false;

void hidCtrlCallback(usb_transfer_t* xfer) {
    g_hid_rt.ctrl_in_flight = false;
    if (!g_hid_rt.closing &&
        xfer->status == USB_TRANSFER_STATUS_COMPLETED &&
        xfer->actual_num_bytes > static_cast<int>(sizeof(usb_setup_packet_t))) {
        const auto* setup = reinterpret_cast<const usb_setup_packet_t*>(xfer->data_buffer);
        const uint8_t* body = xfer->data_buffer + sizeof(usb_setup_packet_t);
        size_t body_len = static_cast<size_t>(xfer->actual_num_bytes) - sizeof(usb_setup_packet_t);
        if (setup->bRequest == USB_B_REQUEST_GET_DESCRIPTOR) {
            parseHidReportDescriptor(body, body_len);
            g_desc_fetch_done = true;
        } else if (setup->bRequest == 0x01) {  // HID GET_REPORT
            bool is_feat = ((setup->wValue >> 8) == 0x03);
            decodeHidReportPayload(body, body_len, is_feat);
        }
    } else {
        g_desc_fetch_done = true;
    }
    cleanupClosedDeviceIfIdle();
}

void pollNextHidGetReport() {
    if (g_hid_rt.closing || !g_hid_rt.dev || !g_hid_rt.ctrl_xfer || g_hid_rt.ctrl_in_flight) {
        return;
    }
    for (size_t step = 0; step < static_cast<size_t>(HidFieldKind::COUNT); ++step) {
        size_t idx = (g_hid_rt.poll_index + step) % static_cast<size_t>(HidFieldKind::COUNT);
        const auto& m = g_hid_rt.fields[idx];
        if (!m.found) continue;
        g_hid_rt.poll_index = static_cast<uint8_t>((idx + 1) % static_cast<size_t>(HidFieldKind::COUNT));

        uint16_t rep_type = m.is_feature ? 0x0300 : 0x0100;  // 3=Feature, 1=Input
        auto* setup = reinterpret_cast<usb_setup_packet_t*>(g_hid_rt.ctrl_xfer->data_buffer);
        setup->bmRequestType = 0xA1;  // Device-to-host | Class | Interface
        setup->bRequest = 0x01;       // HID GET_REPORT
        setup->wValue = static_cast<uint16_t>(rep_type | m.report_id);
        setup->wIndex = g_hid_rt.iface_num;
        setup->wLength = 64;

        g_hid_rt.ctrl_xfer->device_handle = g_hid_rt.dev;
        g_hid_rt.ctrl_xfer->bEndpointAddress = 0;
        g_hid_rt.ctrl_xfer->callback = hidCtrlCallback;
        g_hid_rt.ctrl_xfer->num_bytes = sizeof(usb_setup_packet_t) + 64;
        if (usb_host_transfer_submit_control(g_hid_rt.client, g_hid_rt.ctrl_xfer) == ESP_OK) {
            g_hid_rt.ctrl_in_flight = true;
        }
        return;
    }
}

void openAttachedHidDevice(uint8_t dev_addr) {
    if (g_hid_rt.dev != nullptr) return;
    usb_device_handle_t dev = nullptr;
    if (usb_host_device_open(g_hid_rt.client, dev_addr, &dev) != ESP_OK) return;

    const usb_device_desc_t* dev_desc = nullptr;
    if (usb_host_get_device_descriptor(dev, &dev_desc) != ESP_OK || !dev_desc) {
        usb_host_device_close(g_hid_rt.client, dev);
        return;
    }

    const usb_config_desc_t* cfg = nullptr;
    if (usb_host_get_active_config_descriptor(dev, &cfg) != ESP_OK || !cfg) {
        usb_host_device_close(g_hid_rt.client, dev);
        return;
    }

    bool found = false;
    uint8_t iface_num = 0;
    uint8_t ep_in = 0;
    uint16_t ep_mps = 64;
    uint16_t hid_desc_len = 512;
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
        } else if (dtype == 0x21 && in_hid_iface && len >= 9) {  // HID Descriptor
            hid_desc_len = static_cast<uint16_t>(p[7] | (p[8] << 8));
            if (hid_desc_len == 0 || hid_desc_len > 1024) hid_desc_len = 512;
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
        usb_host_device_close(g_hid_rt.client, dev);
        return;
    }

    if (usb_host_interface_claim(g_hid_rt.client, dev, iface_num, 0) != ESP_OK) {
        usb_host_device_close(g_hid_rt.client, dev);
        return;
    }

    char mfr[64] = {0}, prod[64] = {0}, ser[64] = {0};
    usb_device_info_t info;
    if (usb_host_device_info(dev, &info) == ESP_OK) {
        readUsbStringToBuf(info.str_desc_manufacturer, mfr, sizeof(mfr));
        readUsbStringToBuf(info.str_desc_product, prod, sizeof(prod));
        readUsbStringToBuf(info.str_desc_serial_num, ser, sizeof(ser));
    }

    g_hid_rt.dev = dev;
    g_hid_rt.iface_num = iface_num;
    g_hid_rt.ep_in = ep_in;
    g_hid_rt.ep_mps = ep_mps;
    g_hid_rt.hid_report_desc_len = hid_desc_len;
    g_hid_rt.iface_claimed = true;
    g_hid_rt.closing = false;

    portENTER_CRITICAL(&g_hid_mux);
    memset(&g_hid_pod, 0, sizeof(g_hid_pod));
    g_hid_pod.attached = true;
    g_hid_pod.ac_present = true;
    strncpy(g_hid_pod.status, "OL", sizeof(g_hid_pod.status) - 1);
    g_hid_pod.vid = dev_desc->idVendor;
    g_hid_pod.pid = dev_desc->idProduct;
    memcpy(g_hid_pod.manufacturer, mfr, sizeof(mfr));
    memcpy(g_hid_pod.product, prod, sizeof(prod));
    memcpy(g_hid_pod.serial, ser, sizeof(ser));
    g_hid_pod.last_report_ms = millis();
    portEXIT_CRITICAL(&g_hid_mux);

    // Allocate control transfer buffer large enough for HID Report Descriptor (up to 1024B)
    uint16_t ctrl_buf_len = sizeof(usb_setup_packet_t) + max<uint16_t>(hid_desc_len, 64);
    if (usb_host_transfer_alloc(ctrl_buf_len, 0, &g_hid_rt.ctrl_xfer) == ESP_OK && g_hid_rt.ctrl_xfer) {
        auto* setup = reinterpret_cast<usb_setup_packet_t*>(g_hid_rt.ctrl_xfer->data_buffer);
        setup->bmRequestType = 0x81;  // Device-to-host | Standard | Interface
        setup->bRequest = USB_B_REQUEST_GET_DESCRIPTOR;
        setup->wValue = 0x2200;       // HID Report Descriptor (0x22)
        setup->wIndex = iface_num;
        setup->wLength = hid_desc_len;
        g_hid_rt.ctrl_xfer->device_handle = dev;
        g_hid_rt.ctrl_xfer->bEndpointAddress = 0;
        g_hid_rt.ctrl_xfer->callback = hidCtrlCallback;
        g_hid_rt.ctrl_xfer->num_bytes = sizeof(usb_setup_packet_t) + hid_desc_len;
        g_desc_fetch_done = false;
        if (usb_host_transfer_submit_control(g_hid_rt.client, g_hid_rt.ctrl_xfer) == ESP_OK) {
            g_hid_rt.ctrl_in_flight = true;
            uint32_t t0 = millis();
            while (!g_desc_fetch_done && (millis() - t0 < 500)) {
                usb_host_client_handle_events(g_hid_rt.client, pdMS_TO_TICKS(20));
            }
        }
    }

    if (usb_host_transfer_alloc(ep_mps, 0, &g_hid_rt.xfer) == ESP_OK && g_hid_rt.xfer) {
        g_hid_rt.xfer->device_handle = dev;
        g_hid_rt.xfer->bEndpointAddress = ep_in;
        g_hid_rt.xfer->callback = hidInterruptCallback;
        g_hid_rt.xfer->num_bytes = ep_mps;
        if (usb_host_transfer_submit(g_hid_rt.xfer) == ESP_OK) {
            g_hid_rt.xfer_in_flight = true;
        }
    }

    Serial.printf("[USB-HID] Attached UPS %04x:%04x (%s %s)\n",
                  dev_desc->idVendor, dev_desc->idProduct, mfr, prod);
}

void initiateCloseHidDevice() {
    portENTER_CRITICAL(&g_hid_mux);
    g_hid_pod.attached = false;
    portEXIT_CRITICAL(&g_hid_mux);

    g_hid_rt.closing = true;
    if (g_hid_rt.dev && g_hid_rt.iface_claimed) {
        usb_host_endpoint_halt(g_hid_rt.dev, g_hid_rt.ep_in);
        usb_host_endpoint_flush(g_hid_rt.dev, g_hid_rt.ep_in);
    }
    cleanupClosedDeviceIfIdle();
}

void usbClientEventCb(const usb_host_client_event_msg_t* event_msg, void* /*arg*/) {
    if (event_msg->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
        openAttachedHidDevice(event_msg->new_dev.address);
    } else if (event_msg->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        initiateCloseHidDevice();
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
    if (usb_host_client_register(&cfg, &g_hid_rt.client) != ESP_OK) {
        vTaskDelete(nullptr);
        return;
    }
    while (true) {
        usb_host_client_handle_events(g_hid_rt.client, pdMS_TO_TICKS(250));
        if (g_hid_rt.dev && !g_hid_rt.closing && (millis() - g_hid_rt.last_ctrl_poll_ms >= 1000)) {
            g_hid_rt.last_ctrl_poll_ms = millis();
            pollNextHidGetReport();
        }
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
    UsbHidSharedPod snap;
    portENTER_CRITICAL(&g_hid_mux);
    snap = g_hid_pod;  // Pure POD struct copy (no heap allocations under spinlock)
    portEXIT_CRITICAL(&g_hid_mux);

    if (snap.attached) {
        sample_.valid = true;
        sample_.driver = "usb_hid";
        active_driver_ = "usb_hid";
        sample_.manufacturer = String(snap.manufacturer);
        sample_.model = String(snap.product);
        sample_.serial = String(snap.serial);
        sample_.description = snap.product[0] ? String(snap.product) : "USB HID UPS";
        sample_.status = String(snap.status);
        sample_.has_battery_charge = snap.has_charge;
        sample_.battery_charge = snap.charge;
        sample_.has_battery_runtime = snap.has_runtime;
        sample_.battery_runtime = snap.runtime;
        sample_.has_ups_load = snap.has_load;
        sample_.ups_load = snap.load;
        return;
    }
#endif

    if (!pollUartQ1()) {
        sample_.valid = false;
        sample_.status = "NOCOMM";
        active_driver_ = "none";
    }
}

}  // namespace webnut_ups
