#pragma once

#include <Arduino.h>

namespace webnut_ups {

struct UpsTelemetrySample {
    bool valid = false;
    String driver = "none";
    String name = "ups";
    String description = "ESP32-S3 Satellite UPS";
    String manufacturer;
    String model;
    String serial;
    String status = "UNKNOWN";

    bool has_battery_charge = false;
    float battery_charge = 0.0f;

    bool has_battery_runtime = false;
    float battery_runtime = 0.0f;

    bool has_battery_voltage = false;
    float battery_voltage = 0.0f;

    bool has_ups_load = false;
    float ups_load = 0.0f;

    bool has_input_voltage = false;
    float input_voltage = 0.0f;

    bool has_output_voltage = false;
    float output_voltage = 0.0f;

    bool has_realpower_watts = false;
    float realpower_watts = 0.0f;
};

class UpsReader {
public:
    void begin();
    void loop();
    const UpsTelemetrySample& latest() const { return sample_; }
    const char* activeDriver() const { return active_driver_; }

private:
    bool pollUartQ1();
    void updateSimulated();

    UpsTelemetrySample sample_;
    const char* active_driver_ = "none";
    uint32_t last_poll_ms_ = 0;
};

}  // namespace webnut_ups
