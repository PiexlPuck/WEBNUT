#include "setup_portal.h"

#include <ArduinoJson.h>
#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClient.h>

#include "config.h"
#include "satellite_client.h"

namespace webnut_portal {

namespace {

// Compact dark-mode local setup webpage (served ONLY when unpaired!)
const char SETUP_HTML[] PROGMEM = R"rawliteral(<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WebNUT ESP32-S3 Satellite Setup</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:24px;background:#090d16;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif}
.card{max-width:520px;margin:0 auto 18px;background:#111827;border:1px solid #1f2937;border-radius:14px;padding:20px}
h1{font-size:18px;margin:0 0 6px;color:#fff}h2{font-size:14px;margin:0 0 12px;color:#a5b4fc}
p,.muted{font-size:12px;color:#94a3b8;margin:0 0 12px}
label{display:block;font-size:12px;color:#cbd5e1;margin:10px 0 4px}
input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #334155;background:#0b1220;color:#fff;font-size:13px}
button{margin-top:12px;padding:10px 14px;border-radius:8px;border:0;background:#4f46e5;color:#fff;font-weight:600;font-size:13px;cursor:pointer;width:100%}
button.sec{background:#1e293b;border:1px solid #334155}
.pill{display:inline-block;font-size:11px;padding:3px 8px;border-radius:99px;background:#1e293b;color:#38bdf8;margin-bottom:8px}
.msg{margin-top:10px;padding:10px;border-radius:8px;font-size:12px;display:none}
.ok{display:block;background:#064e3b;color:#6ee7b7;border:1px solid #059669}
.err{display:block;background:#4c0519;color:#fda4af;border:1px solid #e11d48}
.found{margin-top:8px;padding:8px 10px;background:#0b1220;border:1px solid #334155;border-radius:8px;font-size:12px;cursor:pointer}
.found:hover{border-color:#6366f1}
</style>
</head>
<body>
<div class="card">
  <div class="pill">UNPAIRED &bull; SETUP MODE</div>
  <h1>WebNUT ESP32-S3 Satellite</h1>
  <p id="status">Loading device status...</p>
</div>
<div class="card">
  <h2>1. Wi-Fi Connection</h2>
  <label>SSID</label><input id="ssid" placeholder="HomeWiFi">
  <label>Password</label><input id="wpass" type="password" placeholder="Wi-Fi Password">
  <button class="sec" onclick="saveWifi()">Save & Connect Wi-Fi</button>
  <div id="wmsg" class="msg"></div>
</div>
<div class="card">
  <h2>2. Pair with WebNUT (E2EE)</h2>
  <button class="sec" onclick="discover()">Auto-Discover WebNUT on LAN</button>
  <div id="found"></div>
  <label>WebNUT Main URL</label><input id="url" placeholder="http://192.168.1.50:8765">
  <label>Join Token (from Remote Nodes &rarr; Add Repeater Node)</label><input id="tok" placeholder="wnjt_...">
  <label>Satellite Name</label><input id="name" value="esp32-ups">
  <button onclick="pair()">Pair with WebNUT</button>
  <div id="pmsg" class="msg"></div>
  <p class="muted" style="margin-top:10px">Once paired, this setup webpage shuts down completely. You can only unpair remotely from the WebNUT UI.</p>
</div>
<script>
const $=id=>document.getElementById(id);
async function refresh(){
  try{
    const r=await fetch('/api/status');const d=await r.json();
    $('status').textContent=`Device ID: ${d.device_id} | FW v${d.fw_version} | IP: ${d.ip || 'AP Mode'}`;
  }catch(e){$('status').textContent='Offline';}
}
async function discover(){
  const box=$('found');box.textContent='';
  const loading=document.createElement('p');loading.className='muted';loading.style.marginTop='8px';
  loading.textContent='Scanning mDNS & LAN...';box.appendChild(loading);
  const r=await fetch('/api/discover');const d=await r.json();
  box.textContent='';
  if(!d.servers||!d.servers.length){
    const empty=document.createElement('p');empty.className='muted';empty.style.marginTop='8px';
    empty.textContent='No WebNUT servers found via mDNS. Enter your WebNUT URL manually below.';
    box.appendChild(empty);return;
  }
  d.servers.forEach(s=>{
    const row=document.createElement('div');row.className='found';
    const b=document.createElement('strong');b.textContent=s.instance_name||'WebNUT';
    row.appendChild(b);
    row.appendChild(document.createTextNode(` \u2014 ${s.url||''} (v${s.version||'?'})`));
    row.addEventListener('click',()=>{$('url').value=s.url||'';});
    box.appendChild(row);
  });
}
async function saveWifi(){
  const m=$('wmsg');m.className='msg';m.textContent='';
  const r=await fetch('/api/wifi',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ssid:$('ssid').value,password:$('wpass').value})});
  const d=await r.json();
  m.className='msg '+(r.ok?'ok':'err');m.textContent=d.message||d.error||'Done';
}
async function pair(){
  const m=$('pmsg');m.className='msg';m.textContent='';
  const r=await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({main_url:$('url').value,join_token:$('tok').value,node_name:$('name').value})});
  const d=await r.json();
  if(r.ok){m.className='msg ok';m.textContent='Paired! Closing setup portal and starting encrypted telemetry...';}
  else{m.className='msg err';m.textContent=d.error||'Pairing failed';}
}
refresh();
</script>
</body>
</html>)rawliteral";

}  // namespace

void SetupPortal::start(const String& device_id, bool start_softap) {
    if (running_) return;
    device_id_ = device_id;
    shutdown_pending_ = false;
    pending_creds_.clear();

    if (start_softap) {
        String suffix = device_id.substring(max(0, static_cast<int>(device_id.length()) - 4));
        suffix.toUpperCase();
        String ap_ssid = String(webnut_cfg::SOFTAP_PREFIX) + suffix;
        WiFi.mode(WIFI_AP_STA);
        WiFi.softAP(ap_ssid.c_str());
        softap_active_ = true;
        Serial.printf("[PORTAL] SoftAP started: %s (http://%s)\n",
                      ap_ssid.c_str(), WiFi.softAPIP().toString().c_str());
    }

    if (!mdns_active_ && MDNS.begin("webnut-satellite")) {
        mdns_active_ = true;
    }

    server_ = new WebServer(webnut_cfg::SETUP_HTTP_PORT);
    registerRoutes();
    server_->begin();
    running_ = true;
    Serial.printf("[PORTAL] Setup webpage ACTIVE on port %u (LAN IP: %s)\n",
                  webnut_cfg::SETUP_HTTP_PORT, WiFi.localIP().toString().c_str());
}

void SetupPortal::stop() {
    if (!running_) return;
    if (server_) {
        server_->stop();
        server_->close();
        delete server_;
        server_ = nullptr;
    }
    if (mdns_active_) {
        MDNS.end();
        mdns_active_ = false;
    }
    if (softap_active_) {
        WiFi.softAPdisconnect(true);
        WiFi.mode(WIFI_STA);
        softap_active_ = false;
    }
    running_ = false;
    shutdown_pending_ = false;
    Serial.println("[PORTAL] Setup webpage COMPLETELY SHUT DOWN (port 80 closed)");
}

void SetupPortal::loop() {
    if (!running_) return;
    if (server_) server_->handleClient();

    if (shutdown_pending_ && millis() >= shutdown_at_ms_) {
        webnut_storage::PairingCredentials creds = pending_creds_;
        pending_creds_.clear();
        stop();
        if (on_paired_) on_paired_(creds);
    }
}

void SetupPortal::registerRoutes() {
    server_->on("/", HTTP_GET, [this]() { handleIndex(); });
    server_->on("/api/status", HTTP_GET, [this]() { handleStatus(); });
    server_->on("/api/discover", HTTP_GET, [this]() { handleDiscover(); });
    server_->on("/api/wifi", HTTP_POST, [this]() { handleSaveWifi(); });
    server_->on("/api/pair", HTTP_POST, [this]() { handlePair(); });
    server_->onNotFound([this]() { handleIndex(); });
}

void SetupPortal::handleIndex() {
    server_->send_P(200, "text/html", SETUP_HTML);
}

void SetupPortal::handleStatus() {
    JsonDocument doc;
    doc["device_id"] = device_id_;
    doc["fw_version"] = webnut_cfg::FW_VERSION;
    doc["paired"] = false;
    doc["wifi_connected"] = (WiFi.status() == WL_CONNECTED);
    doc["ip"] = (WiFi.status() == WL_CONNECTED) ? WiFi.localIP().toString() : WiFi.softAPIP().toString();
    String out;
    serializeJson(doc, out);
    server_->send(200, "application/json", out);
}

void SetupPortal::handleDiscover() {
    JsonDocument doc;
    JsonArray arr = doc["servers"].to<JsonArray>();

    // 1. mDNS lookup for _webnut._tcp
    if (mdns_active_) {
        int n = MDNS.queryService(webnut_cfg::MDNS_SERVICE_TYPE, webnut_cfg::MDNS_PROTO);
        for (int i = 0; i < n; ++i) {
            String ip = MDNS.IP(i).toString();
            uint16_t port = MDNS.port(i);
            String url = "http://" + ip + ":" + String(port);
            JsonObject item = arr.add<JsonObject>();
            item["url"] = url;
            item["instance_name"] = MDNS.hostname(i);
            item["version"] = "mDNS";
        }
    }

    // 2. Quick TCP probe across common local server addresses on port 8765 if on Wi-Fi
    if (arr.size() == 0 && WiFi.status() == WL_CONNECTED) {
        IPAddress local = WiFi.localIP();
        IPAddress gw = WiFi.gatewayIP();
        for (int host = 1; host <= 254; ++host) {
            if (host == local[3]) continue;
            IPAddress cand(local[0], local[1], local[2], host);
            WiFiClient probe;
            // Fast 18ms non-blocking connect check on WebNUT's default port 8765
            if (!probe.connect(cand, 8765, (cand == gw) ? 100 : 18)) {
                continue;
            }
            probe.stop();
            String url = "http://" + cand.toString() + ":8765";
            HTTPClient http;
            WiFiClient cli;
            http.setTimeout(500);
            if (http.begin(cli, url + "/api/satellites/discover")) {
                if (http.GET() == 200) {
                    JsonDocument pdoc;
                    if (deserializeJson(pdoc, http.getString()) == DeserializationError::Ok &&
                        String(pdoc["service"] | "") == "webnut") {
                        JsonObject item = arr.add<JsonObject>();
                        item["url"] = url;
                        item["instance_name"] = pdoc["instance_name"] | "WebNUT";
                        item["version"] = pdoc["version"] | "";
                    }
                }
                http.end();
            }
            if (arr.size() >= 5) break;
        }
    }

    String out;
    serializeJson(doc, out);
    server_->send(200, "application/json", out);
}

void SetupPortal::handleSaveWifi() {
    JsonDocument doc;
    if (deserializeJson(doc, server_->arg("plain")) != DeserializationError::Ok) {
        server_->send(400, "application/json", "{\"error\":\"Invalid JSON\"}");
        return;
    }
    String ssid = doc["ssid"] | "";
    String pass = doc["password"] | "";
    ssid.trim();
    if (ssid.isEmpty()) {
        server_->send(400, "application/json", "{\"error\":\"SSID is required\"}");
        return;
    }
    if (on_wifi_updated_) on_wifi_updated_(ssid, pass);
    server_->send(200, "application/json", "{\"message\":\"Wi-Fi saved; connecting...\"}");
}

void SetupPortal::handlePair() {
    JsonDocument doc;
    if (deserializeJson(doc, server_->arg("plain")) != DeserializationError::Ok) {
        server_->send(400, "application/json", "{\"error\":\"Invalid JSON\"}");
        return;
    }
    String main_url = doc["main_url"] | "";
    String join_token = doc["join_token"] | "";
    String node_name = doc["node_name"] | "esp32-ups";
    main_url.trim();
    join_token.trim();
    node_name.trim();

    if (main_url.isEmpty() || join_token.isEmpty() || node_name.isEmpty()) {
        server_->send(400, "application/json", "{\"error\":\"main_url, join_token, and node_name are required\"}");
        return;
    }

    auto res = webnut_sat::SatelliteClient::pairWithServer(main_url, join_token, node_name, device_id_);
    if (!res.ok) {
        JsonDocument edoc;
        edoc["error"] = res.error;
        String out;
        serializeJson(edoc, out);
        server_->send(401, "application/json", out);
        return;
    }

    pending_creds_ = res.creds;
    shutdown_pending_ = true;
    shutdown_at_ms_ = millis() + webnut_cfg::PORTAL_SHUTDOWN_DELAY_MS;

    JsonDocument okdoc;
    okdoc["ok"] = true;
    okdoc["node_slug"] = res.creds.node_slug;
    String out;
    serializeJson(okdoc, out);
    server_->send(200, "application/json", out);
}

}  // namespace webnut_portal
