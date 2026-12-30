<div align="center">

<img src="frontend/public/favicon.svg" alt="WebNUT Logo" width="76" height="76" />

# WebNUT — UPS & Power Orchestrator

**A self-hosted, Docker-first UPS manager, Smart NUT Repeater, outage orchestrator, and Wake-on-LAN recovery suite.**

[![Version](https://img.shields.io/badge/version-v3.6.0-6366f1?style=for-the-badge)](VERSION)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981?style=for-the-badge)](LICENSE)
[![Docker](https://img.shields.io/badge/Docker-Compose%20v2-2496ED?style=for-the-badge&logo=docker&logoColor=white)](docker-compose.yml)
[![FastAPI](https://img.shields.io/badge/Backend-FastAPI-009688?style=for-the-badge&logo=fastapi&logoColor=white)](backend/app/main.py)
[![React](https://img.shields.io/badge/Frontend-React%20%2B%20Vite-61DAFB?style=for-the-badge&logo=react&logoColor=black)](frontend/package.json)
[![HACS](https://img.shields.io/badge/Home%20Assistant-HACS-41BDF5?style=for-the-badge&logo=homeassistant&logoColor=white)](hacs.json)

[Quickstart](#-quickstart) • [Staged NUT Migration](#-migrating-from-native-nut) • [ESP32-S3 Satellite](#-esp32-s3-telemetry-satellite--web-flasher) • [Home Assistant](#home-assistant-integration) • [Architecture](#-architecture) • [Troubleshooting](#-troubleshooting--prerequisites)

</div>

---

## ✨ Key Features

| Area | What WebNUT Gives You |
|---|---|
| **Unified UPS Setup & Control** | Configure **USB**, **USB-Serial**, **SNMP** (`v1`/`v2c`/`v3` + subnet scan), or **External NUT** upstream servers from one UI, plus instant UPS commands and a **Self-Test Scheduler** (automatically hidden on UPS hardware without test commands). |
| **Smart NUT Repeater (`3493`)** | Exposes mirrored upstream UPSes and per-host virtual UPS streams (`host@webnut-ip`) so Proxmox, NAS, Linux, and Windows clients obey UI-managed shutdown thresholds and disconnect grace policies without manual file editing. |
| **Two-Phase Native NUT Migration** | Installer auto-detects host `/etc/nut` installs, imports & backs up configs, boots safely with `WEBNUT_NUT_ACTIVE=false` (showing a persistent red banner + pre-cutover config lint & diff viewer), and switches over cleanly with `--complete-migration`. |
| **Migration Active IP Checker** | Opt-in, **manual-only** LAN subnet scanner enabled during Migration Mode (`WEBNUT_IP_CHECKER_ENABLED=true`) that sweeps an IPv4 CIDR, resolves hostnames, replaces prior scan results in SQLite, and lets you add discovered hosts with one click (+ automatic ARP MAC lookup). |
| **Hosts, Clients & Staged WoL** | Manage hosts with **One-Button SSH/SFTP Client Deployment** (password or Ed25519/custom SSH key auth), **Cross-VLAN WoL Relay via Repeater Nodes** + live **WoL Diagnostics**, battery `%` recovery thresholds, and **Always-on-OB vs Shutdown-Only** outage recovery modes. |
| **Full-Flow Outage Drills** | Run on-demand or scheduled **Dry-Run** and **Live** outage/recovery drills with step-by-step reports and `[TEST]`-tagged notifications. |
| **Distributed Repeater Nodes & ESP32-S3 Satellites** | Pair remote Linux/Raspberry Pi repeater containers (`docker-compose.repeater.yml`) or lightweight **ESP32-S3 E2EE Telemetry Satellites** (`firmware/esp32-s3-satellite/`, AES-256-GCM + P-256 ECDH) to monitor distant USB/Serial UPSes or relay Wake-on-LAN broadcasts across VLANs. |
| **Integrations, Alerts & Security** | Built-in **Home Assistant** (`custom_components/webnut`), **Homepage**, **Prometheus** `/metrics` + **Grafana** dashboard export, multi-provider alerts (**Pushover, Discord, Slack, ntfy, Generic Webhook**), and optional **Web UI Login Protection**. |

---

## 🚀 Quickstart

### Option 1: One-Line Interactive Installer (Recommended)

Run on your Linux Docker host (`git`, `docker`, and `docker compose` v2 required):

```bash
curl -fsSL https://raw.githubusercontent.com/PiexlPuck/WEBNUT/main/scripts/install.sh | bash
```

The installer:
1. Checks for an existing native NUT install (`/etc/nut/*`, systemd units, `apt`/`dnf` packages) and offers **Staged Migration Mode** if found.
2. Walks through `.env` (`TZ`, `WEB_PORT`, `NUT_PORT`, plus optional migration-mode Active IP Checker opt-in).
3. Offers the USB / USB-Serial passthrough wizard (`docker-compose.override.yml` + optional `udev` symlinks).
4. Builds, starts, and health-checks WEBNUT, then launches the in-app **Startup Setup Wizard** on first visit.

### Option 2: Manual Docker Compose

```bash
cp .env.example .env
docker compose up -d --build
```

Open **`http://<host-ip>:8765`** in your browser. On first boot, `./data/nut` is seeded with default NUT configs and `nut:nut` (`0640`) permissions.

### Updating WEBNUT

In-place updates preserve `.env`, `docker-compose.override.yml`, `./data/app/app.db`, and `./data/nut/*`:

```bash
curl -fsSL https://raw.githubusercontent.com/PiexlPuck/WEBNUT/main/scripts/install.sh | bash -s -- --update
```

Or from an existing clone:

```bash
cd WEBNUT && ./scripts/install.sh --update
```

---

## 🔄 Migrating from Native NUT

If your Raspberry Pi or Linux server already runs `nut-server` / `nut-client`, starting WEBNUT normally would collide on USB ownership and port `3493`. Use the built-in two-phase migration:

1. **Phase 1 — Stage & Configure (Host NUT stays online):**
   - Run `install.sh` and choose **`[M] Staged Migration Mode`**.
   - Your existing `/etc/nut/{nut.conf,ups.conf,upsd.conf,upsd.users,upsmon.conf}` are copied into `./data/nut/` (with an untouched backup in `./data/nut/.host_nut_backup/<timestamp>/`).
   - `.env` sets `WEBNUT_NUT_ACTIVE=false` (and optionally `WEBNUT_IP_CHECKER_ENABLED=true` if you want the manual **Active IP Checker** while migrating).
   - WEBNUT starts **without** claiming USB devices or binding port `3493`, displaying a persistent **red Migration Mode banner** in the Web UI and a **Pre-Cutover Config Check & Diff** tool in **UPS Setup**.
2. **Phase 2 — Cutover (Remove host NUT & activate WEBNUT):**
   - Once you have configured Managed Hosts, alerts, recovery rules, and reviewed NUT configs in the UI, run:
     ```bash
     cd /path/to/WEBNUT && ./scripts/install.sh --complete-migration
     ```
   - This stops/disables host NUT services, removes native NUT packages, disables the migration-only IP Checker, sets `WEBNUT_NUT_ACTIVE=true`, recreates the container, and clears the red banner.

---

## 🔌 USB & Remote Repeater Setup

### Adding a USB or USB-Serial Adapter Later

```bash
cd /path/to/WEBNUT && ./scripts/add-usb-serial.sh
```

Snapshots current devices, detects newly plugged adapters, optionally creates a persistent `/dev/webnut-ups-<alias>` `udev` symlink, writes `docker-compose.override.yml`, and recreates the container.

### Deploying a Distributed Repeater Node

Use [`docker-compose.repeater.yml`](docker-compose.repeater.yml) on a secondary host attached to another UPS (or sitting on another VLAN for **WoL relaying**), then pair it using a join token generated under **UPS Setup & Control → Repeaters**:

```bash
docker compose -f docker-compose.repeater.yml up -d --build
```

---

## 📡 ESP32-S3 Telemetry Satellite & Web Flasher

Monitor a remote USB HID or RS-232 Serial UPS (or relay Wake-on-LAN magic packets on another VLAN) using a \$5–\$8 **ESP32-S3** board — no Raspberry Pi or remote NUT daemon required:

- **In-App Flasher & Hardware Guide:** Open **UPS Setup & Control → Remote Nodes → ESP32-S3 Flasher & Guide** inside WebNUT to view interactive USB-OTG / MAX3232 wiring checklists, flash directly over Web Serial (`esptool-js`), download the bundled PlatformIO source ZIP offline, and generate a 1-time join token.
- **Hosted HTTPS Web Flasher:** Flash from Chrome or Edge in one click at **`https://piexlpuck.github.io/WEBNUT/`** (also works when accessing WebNUT over plain LAN HTTP).
- **Security Architecture:** Ephemeral **P-256 ECDH** + **HMAC-SHA256** join-token proof + **HKDF-SHA256** + **AES-256-GCM** encrypted telemetry frames with anti-replay sequence counters and server-controlled unpairing (plus a 10-second physical `BOOT` button factory reset fallback). Full protocol spec in [`docs/ESP32_S3_SATELLITE.md`](docs/ESP32_S3_SATELLITE.md).

---

<a id="home-assistant-integration"></a>
## 🏠 Home Assistant Integration

WebNUT ships a native Home Assistant custom integration ([`custom_components/webnut`](custom_components/webnut)) compatible with HACS / Marketplace (`hacs.json`):

1. **HACS / Marketplace:** Add `https://github.com/PiexlPuck/WEBNUT` as a Custom Integration repository, install **WebNUT**, and restart Home Assistant (or download `webnut-homeassistant.zip` directly from **Integrations → Home Assistant** inside the WebNUT UI).
2. **Add Integration:** In Home Assistant, go to **Settings → Devices & Services → Add Integration → WebNUT** and enter your WebNUT host, port (`8765`), and Integration API key (auto-required whenever Web UI Login Protection is enabled).

---

## 🏗 Architecture

```mermaid
flowchart LR
    UPS["USB / Serial / SNMP / External UPS"] --> Drivers["upsdrvctl / snmp-ups"]
    Drivers --> InternalUpsd["Internal upsd (127.0.0.1:3494)"]
    RemoteRep["Remote Repeater Nodes"] <-->|"WebSocket Tunnel + WoL RPC"| Backend
    InternalUpsd <--> Backend["WebNUT FastAPI + React UI (:8765)"]
    Backend <--> SQLite["SQLite (/app/data/app.db)"]
    Backend --> Repeater["Smart NUT Repeater (0.0.0.0:3493)"]
    Repeater --> Clients["LAN Clients (Proxmox / NAS / Linux / Windows)"]
    Backend -->|"WoL / SSH Keys / Alerts / Metrics"| LAN["Managed Hosts & Integrations"]
```

- Single container managed by `supervisord` (`network_mode: host` for Layer-2 WoL broadcasts and ARP inspection).
- Atomic config writes to `/etc/nut/*` with automatic `.backups/` snapshots and rollback if daemon reloads fail.
- Fernet-encrypted SSH passwords/keys (`id_ed25519` instance key at `/app/data/id_ed25519`), scrypt-hashed optional Web UI login, and audit logs persisted in `/app/data/app.db`.

---

## ⚙ Environment & Volumes

### Main Instance (`docker-compose.yml`)

| Variable | Default | Purpose |
|---|---|---|
| `TZ` | `UTC` | Container timezone |
| `WEB_PORT` | `8765` | Web UI & REST/WebSocket API port |
| `NUT_PORT` | `3493` | Public Smart NUT Repeater port for LAN clients |
| `WEBNUT_NUT_ACTIVE` | `true` | Set `false` during staged native NUT migration (skips local NUT daemons & port `3493`) |
| `WEBNUT_IP_CHECKER_ENABLED` | `false` | Enables manual-only Active IP Checker **only when** `WEBNUT_NUT_ACTIVE=false` |
| `WEBNUT_INTERNAL_NUT_PORT` | `3494` | Loopback port for internal `upsd` |

| Host Path | Container Path | Purpose |
|---|---|---|
| `./data/nut` | `/etc/nut` | NUT config files, `.backups/`, and `.host_nut_backup/` |
| `./data/app` | `/app/data` | SQLite database (`app.db`), `.secret.key`, and instance SSH keys (`id_ed25519*`) |

### Repeater Node (`docker-compose.repeater.yml`)

| Variable | Default | Purpose |
|---|---|---|
| `WEBNUT_ROLE` | `repeater` | Runs container in Remote Repeater mode |
| `WEBNUT_MAIN_URL` | `""` | Optional main WebNUT URL for zero-touch pairing |
| `WEBNUT_JOIN_TOKEN` | `""` | One-time join token created on the main WebNUT instance |
| `WEBNUT_NODE_NAME` | `""` | Display name for the repeater node |
| `WEBNUT_REPEATER_PUBLIC_URL` | `""` | Optional reachable URL advertised for this repeater |

---

## 🛠 Troubleshooting & Prerequisites

<details>
<summary><strong>USB UPS Passthrough Troubleshooting</strong></summary>

1. **Device not found or `libusb1: Could not open any HID devices: no USB buses found`:**
   - Run `lsusb` on the host to verify kernel detection.
   - Ensure [`docker-compose.yml`](docker-compose.yml) live-mounts `/dev/bus/usb:/dev/bus/usb` under `volumes:` alongside `device_cgroup_rules: ["c 189:* rwm"]` (so USB hot-plugging and CyberPower `0764:0601` USB re-enumeration stay accessible without container restarts).
   - If upgrading from an older `docker-compose.yml` that used static `devices:`, recreate the container once with `docker compose up -d --force-recreate` (or uncomment `privileged: true` in `docker-compose.yml` if running inside an unprivileged LXC container that restricts `device_cgroup_rules`).
2. **USB claim / busy errors (`usbhid-ups`):**
   - Stop any native host NUT services (`sudo systemctl stop nut-server nut-client nut-driver.target`) unless intentionally running WebNUT in Staged Migration Mode (`WEBNUT_NUT_ACTIVE=false`).
3. **Intermittent disconnects:**
   - Add `pollinterval = 10` or match `vendorid` / `productid` / `serial` in `ups.conf` (`maxretry = 3` is set by default).

</details>

<details>
<summary><strong>BIOS / NIC Wake-on-LAN Prerequisites</strong></summary>

1. **BIOS / UEFI:**
   - Enable **Wake-on-LAN** / **Power On By PCI-E** / **Resume by LAN**.
   - Disable **ErP / EuP Ready** so standby power remains on the NIC in S5 shutdown.
   - Set **Restore on AC Power Loss** to **Power Off** (or **Last State**) so WebNUT controls staggered startup by battery `%`.
2. **OS NIC Settings:**
   - **Linux:** Confirm `ethtool <physical-nic>` reports `Wake-on: g` (on Proxmox, apply to the physical NIC such as `eno1`/`enpXs0`, not `vmbr0`, and persist via `post-up /sbin/ethtool -s <nic> wol g`).
   - **Windows:** Enable *Wake on Magic Packet* and *Allow this device to wake the computer* in Device Manager; disable *Fast Startup* if S5 WoL is unreliable.
3. **VLANs / Subnets:**
   - Wake-on-LAN is Layer-2 broadcast (`network_mode: host` required). If WebNUT and a target host sit on different VLANs, assign a paired Repeater node on that VLAN as the host's **WoL Relay Route** and verify with **WoL Diag** (or configure a static ARP + directed broadcast rule on your router).

</details>

<details>
<summary><strong>Development & Automated Tests</strong></summary>

```bash
# Backend unit & API tests
cd backend
python -m venv .venv
.venv/Scripts/pip install -r requirements.txt -r requirements-dev.txt   # Linux/macOS: .venv/bin/pip
.venv/Scripts/python -m pytest -v tests                                 # Linux/macOS: .venv/bin/pytest -v tests

# Frontend typecheck & production build
cd frontend
npm ci
npm run build
```

</details>
