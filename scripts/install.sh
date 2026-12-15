#!/usr/bin/env bash
set -euo pipefail

# WEBNUT One-Line Interactive Installer, Updater & Native NUT Migration Tool
# Install or update interactively:
#   curl -fsSL https://raw.githubusercontent.com/PiexlPuck/WEBNUT/main/scripts/install.sh | bash
# Non-interactive in-place update:
#   curl -fsSL https://raw.githubusercontent.com/PiexlPuck/WEBNUT/main/scripts/install.sh | bash -s -- --update
# Complete Phase 2 of a staged native NUT migration:
#   ./scripts/install.sh --complete-migration

REPO_URL="${WEBNUT_REPO_URL:-https://github.com/PiexlPuck/WEBNUT.git}"
DEFAULT_DIR="${WEBNUT_INSTALL_DIR:-$PWD/WEBNUT}"

AUTO_UPDATE=0
FORCE_RECONFIGURE=0
COMPLETE_MIGRATION=0
TARGET_DIR_ARG=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --update)
      AUTO_UPDATE=1
      shift
      ;;
    --reconfigure)
      FORCE_RECONFIGURE=1
      shift
      ;;
    --complete-migration)
      COMPLETE_MIGRATION=1
      shift
      ;;
    --dir)
      TARGET_DIR_ARG="${2:-}"
      shift 2
      ;;
    -h|--help)
      cat << 'EOF'
Usage: install.sh [--update] [--reconfigure] [--complete-migration] [--dir <path>]

Install WEBNUT cleanly on a fresh host, migrate from an existing native NUT
installation in two safe phases, or update an existing WEBNUT installation
in-place while preserving .env, data/, and USB passthrough.

Options:
  --update               Pull latest code and rebuild/restart in-place
  --reconfigure          Re-run .env and USB/Serial configuration wizards
  --complete-migration   Phase 2: stop/remove host NUT and activate WEBNUT NUT
  --dir <path>           Target WEBNUT installation directory
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

read_tty() {
  local prompt="$1"
  local varname="$2"
  local val=""
  if [ -r /dev/tty ]; then
    printf "%s" "$prompt" > /dev/tty
    IFS= read -r val < /dev/tty || true
  else
    printf "%s" "$prompt"
    IFS= read -r val || true
  fi
  printf -v "$varname" "%s" "$val"
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: '$1' is required but not installed." >&2
    exit 1
  fi
}

run_root() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    echo "Error: root privileges (or sudo) are required to run: $*" >&2
    return 1
  fi
}

DOCKER_USE_ROOT=0

run_docker() {
  if [ "$DOCKER_USE_ROOT" -eq 1 ]; then
    run_root docker "$@"
  else
    docker "$@"
  fi
}

detect_pkg_mgr() {
  if command -v apt-get >/dev/null 2>&1; then
    echo "apt"
  elif command -v dnf >/dev/null 2>&1; then
    echo "dnf"
  elif command -v yum >/dev/null 2>&1; then
    echo "yum"
  else
    echo ""
  fi
}

install_host_packages() {
  local pkg_mgr
  pkg_mgr="$(detect_pkg_mgr)"
  case "$pkg_mgr" in
    apt)
      run_root apt-get update
      run_root apt-get install -y "$@"
      ;;
    dnf)
      run_root dnf install -y "$@"
      ;;
    yum)
      run_root yum install -y "$@"
      ;;
    *)
      echo "Error: no supported package manager (apt-get/dnf/yum) found to install: $*" >&2
      return 1
      ;;
  esac
}

ensure_prerequisites() {
  local pkg_mgr
  pkg_mgr="$(detect_pkg_mgr)"

  # 1. Check basic CLI tools (git, curl)
  local missing_pkgs=()
  command -v git >/dev/null 2>&1 || missing_pkgs+=("git")
  command -v curl >/dev/null 2>&1 || missing_pkgs+=("curl")

  if [ "${#missing_pkgs[@]}" -gt 0 ]; then
    echo "Missing required tool(s): ${missing_pkgs[*]}"
    if [ -n "$pkg_mgr" ] && [ "$AUTO_UPDATE" -eq 0 ]; then
      local install_basic=""
      read_tty "Install ${missing_pkgs[*]} now via ${pkg_mgr}? [Y/n]: " install_basic
      if [ "${install_basic:-Y}" != "n" ] && [ "${install_basic:-Y}" != "N" ]; then
        install_host_packages "${missing_pkgs[@]}"
      fi
    fi
    for cmd in "${missing_pkgs[@]}"; do
      require_cmd "$cmd"
    done
  fi

  # 2. Check Docker Engine
  if ! command -v docker >/dev/null 2>&1; then
    echo "Docker is not installed."
    if [ "$AUTO_UPDATE" -eq 0 ]; then
      local install_docker=""
      read_tty "Install Docker Engine & Compose plugin via https://get.docker.com now? [Y/n]: " install_docker
      if [ "${install_docker:-Y}" != "n" ] && [ "${install_docker:-Y}" != "N" ]; then
        curl -fsSL https://get.docker.com | run_root sh
        if command -v systemctl >/dev/null 2>&1; then
          run_root systemctl enable --now docker 2>/dev/null || true
        fi
        if [ "$(id -u)" -ne 0 ] && [ -n "${USER:-}" ]; then
          run_root usermod -aG docker "$USER" 2>/dev/null || true
          echo "Added '$USER' to the 'docker' group (takes effect on next login; using elevated privileges for this run)."
          DOCKER_USE_ROOT=1
        fi
      fi
    fi
    require_cmd docker
  fi

  # 3. Check Docker daemon is running & accessible
  if ! run_docker info >/dev/null 2>&1; then
    if command -v systemctl >/dev/null 2>&1 && ! systemctl is-active --quiet docker 2>/dev/null; then
      echo "Docker daemon is not running. Starting docker.service..."
      run_root systemctl enable --now docker 2>/dev/null || true
      for _ in $(seq 1 5); do
        if docker info >/dev/null 2>&1 || run_root docker info >/dev/null 2>&1; then
          break
        fi
        sleep 1
      done
    fi

    if ! docker info >/dev/null 2>&1; then
      if [ "$(id -u)" -ne 0 ] && run_root docker info >/dev/null 2>&1; then
        DOCKER_USE_ROOT=1
        echo "Note: Using elevated privileges for Docker during this run."
        echo "      To run Docker without sudo later, run: sudo usermod -aG docker \"\$USER\" (then re-login)."
      else
        echo "Error: Docker daemon is not running or /var/run/docker.sock is not accessible." >&2
        echo "Start Docker (e.g. 'sudo systemctl start docker') or check Docker permissions and re-run." >&2
        exit 1
      fi
    fi
  fi

  # 4. Check Docker Compose v2 plugin
  if ! run_docker compose version >/dev/null 2>&1; then
    echo "Docker Compose v2 plugin ('docker compose') is missing."
    if [ -n "$pkg_mgr" ] && [ "$AUTO_UPDATE" -eq 0 ]; then
      local install_compose=""
      read_tty "Install 'docker-compose-plugin' now via ${pkg_mgr}? [Y/n]: " install_compose
      if [ "${install_compose:-Y}" != "n" ] && [ "${install_compose:-Y}" != "N" ]; then
        install_host_packages docker-compose-plugin
      fi
    fi
    if ! run_docker compose version >/dev/null 2>&1; then
      echo "Error: Docker Compose v2 plugin ('docker compose') is required." >&2
      exit 1
    fi
  fi
}

UDEV_UPDATED=0

detect_docker_userns_mode() {
  local sec_opts="" def_rt=""
  sec_opts="$(run_docker info --format '{{.SecurityOptions}}' 2>/dev/null || true)"
  def_rt="$(run_docker info --format '{{.DefaultRuntime}}' 2>/dev/null || true)"

  if printf "%s" "$sec_opts" | grep -q "name=rootless"; then
    printf "%s" ""
    return 0
  fi
  if printf "%s" "$def_rt" | grep -qi "sysbox"; then
    printf "%s" ""
    return 0
  fi
  printf "%s" "host"
}

detect_docker_sysfs_mount_mode() {
  local sec_opts="" def_rt=""
  sec_opts="$(run_docker info --format '{{.SecurityOptions}}' 2>/dev/null || true)"
  def_rt="$(run_docker info --format '{{.DefaultRuntime}}' 2>/dev/null || true)"

  # In rootless Docker, Sysbox, or Docker inside an unprivileged LXC userns,
  # a ':ro' bind-remount on /sys/* fails in runc with EPERM (MNT_LOCKED flags 0x5021),
  # whereas 'rw' skips MS_REMOUNT while kernel DAC (uid=65534) still keeps /sys non-writable.
  if printf "%s" "$sec_opts" | grep -q "name=rootless"; then
    printf "%s" "rw"
    return 0
  fi
  if printf "%s" "$def_rt" | grep -qi "sysbox"; then
    printf "%s" "rw"
    return 0
  fi
  if [ -f /proc/self/uid_map ] && ! awk '$1 == 0 && $2 == 0 && $3 == 4294967295 { ok = 1 } END { exit !ok }' /proc/self/uid_map 2>/dev/null; then
    printf "%s" "rw"
    return 0
  fi
  printf "%s" "ro"
}

detect_docker_mapped_gid() {
  local sec_opts=""
  sec_opts="$(run_docker info --format '{{.SecurityOptions}}' 2>/dev/null || true)"

  if printf "%s" "$sec_opts" | grep -q "name=rootless"; then
    if [ "$(id -u)" -ne 0 ]; then
      id -g
      return 0
    elif [ -n "${SUDO_GID:-}" ] && [ "${SUDO_GID}" != "0" ]; then
      printf "%s\n" "$SUDO_GID"
      return 0
    fi
  fi

  return 0
}

build_webnut_usb_udev_rules() {
  local mapped_gid="$1"
  local ups_conf_path="${2:-./data/nut/ups.conf}"
  # Dedicated pure-UPS vendor IDs (APC, CyberPower, Eaton/MGE, Tripp Lite, Liebert/Vertiv,
  # PowerCOM, Cypress UPS, Phoenixtec, Powerware, Lakeview/Richcomm, EcoFlow — mode 0660)
  local std_vids="051d 0764 0463 09ae 10af 0d9f 0665 06da 0592 0925 3746"
  # All remaining official NUT 62-nut-usbups.rules exact vid:pid models on shared vendor IDs
  # (HP, Dell, Belkin, STMicro OEM, Microchip OEM, IBM, Delta, iDowell, Unitek, Masterguard,
  # Socomec/Legrand, Arduino HID UPS, AEG, Ever, Salicru, Powervar, Ablerex/Krauler)
  local std_vid_pids="0001:0000 03f0:0001 03f0:1f01 03f0:1f02 03f0:1f06 03f0:1f08 03f0:1f09 03f0:1f0a 03f0:1fe0 03f0:1fe1 03f0:1fe2 03f0:1fe3 03f0:1fe5 03f0:1fe6 03f0:1fe7 03f0:1fe8 047c:ffff 0483:0035 0483:a113 04b3:0001 04b4:5500 04d8:d004 04d8:d005 050d:0375 050d:0551 050d:0750 050d:0751 050d:0900 050d:0910 050d:0912 050d:0980 050d:0f51 050d:1100 05b8:0000 05dd:041b 05dd:a011 075d:0300 0f03:0001 14f0:00c9 1cb0:0032 1cb0:0035 1cb0:0038 2341:0036 2341:8036 2a03:0036 2a03:0040 2a03:8036 2a03:8040 2b2d:ffff 2e51:0000 2e51:ffff 2e66:0201 2e66:0202 2e66:0203 2e66:0300 4234:0002 ffff:0000"

  cat << EOF
# Managed by WEBNUT scripts/install.sh — scoped 0660 USB UPS access (all NUT UPS models) for Docker rootless GID ${mapped_gid}
EOF
  local vid vp v_part p_part
  for vid in $std_vids; do
    printf 'SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="%s", GROUP="%s", MODE="0660"\n' "$vid" "$mapped_gid"
  done
  for vp in $std_vid_pids; do
    v_part="${vp%%:*}"
    p_part="${vp##*:}"
    printf 'SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="%s", ATTR{idProduct}=="%s", GROUP="%s", MODE="0660"\n' "$v_part" "$p_part" "$mapped_gid"
  done

  if [ -f "$ups_conf_path" ]; then
    awk -v gid="$mapped_gid" -v std="$std_vids" -v std_vp="$std_vid_pids" '
      BEGIN {
        n = split(std, arr, " ")
        for (i = 1; i <= n; i++) known[tolower(arr[i])] = 1
        m = split(std_vp, vp_arr, " ")
        for (i = 1; i <= m; i++) seen_vp[tolower(vp_arr[i])] = 1
        vid = ""; pid = ""
      }
      function flush_entry() {
        if (vid != "") {
          if (pid != "" && !(vid ":" pid in seen_vp)) {
            if (!(vid in known)) {
              printf "SUBSYSTEM==\"usb\", ENV{DEVTYPE}==\"usb_device\", ATTR{idVendor}==\"%s\", ATTR{idProduct}==\"%s\", GROUP=\"%s\", MODE=\"0660\"\n", vid, pid, gid
            }
            seen_vp[vid ":" pid] = 1
          } else if (pid == "" && !(vid in known) && !(vid in seen_v)) {
            printf "SUBSYSTEM==\"usb\", ENV{DEVTYPE}==\"usb_device\", ATTR{idVendor}==\"%s\", GROUP=\"%s\", MODE=\"0660\"\n", vid, gid
            seen_v[vid] = 1
          }
        }
        vid = ""; pid = ""
      }
      /^[[:space:]]*\[/ { flush_entry(); next }
      /^[[:space:]]*vendorid[[:space:]]*=/ {
        v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); gsub(/["'\''[:space:]]/, "", v); vid = tolower(v); next
      }
      /^[[:space:]]*productid[[:space:]]*=/ {
        p = $0; sub(/^[^=]*=[[:space:]]*/, "", p); gsub(/["'\''[:space:]]/, "", p); pid = tolower(p); next
      }
      END { flush_entry() }
    ' "$ups_conf_path"
  fi
}

ensure_usb_ups_udev_permissions() {
  UDEV_UPDATED=0
  local desired_userns="" desired_sysfs_mode=""
  desired_userns="$(detect_docker_userns_mode)"
  desired_sysfs_mode="$(detect_docker_sysfs_mount_mode)"
  if [ -f ".env" ]; then
    set_env_var "WEBNUT_USERNS_MODE" "$desired_userns" ".env"
    set_env_var "WEBNUT_SYSFS_MOUNT_MODE" "$desired_sysfs_mode" ".env"
  fi

  [ -d /etc/udev/rules.d ] || return 0
  local rule_file="/etc/udev/rules.d/99-webnut-usbups.rules"

  local mapped_gid=""
  mapped_gid="$(detect_docker_mapped_gid || true)"
  if [ -z "$mapped_gid" ] || [ "$mapped_gid" = "0" ]; then
    if [ "$desired_userns" = "host" ] && [ -f "$rule_file" ] && grep -q "^# Managed by WEBNUT" "$rule_file" 2>/dev/null; then
      if run_root rm -f "$rule_file" 2>/dev/null; then
        run_root udevadm control --reload-rules 2>/dev/null || true
        run_root udevadm trigger --subsystem-match=usb 2>/dev/null || true
      fi
    fi
    return 0
  fi

  local tmp_rule=""
  tmp_rule="$(mktemp)"
  build_webnut_usb_udev_rules "$mapped_gid" "./data/nut/ups.conf" > "$tmp_rule"

  if [ -f "$rule_file" ] && cmp -s "$tmp_rule" "$rule_file" 2>/dev/null; then
    rm -f "$tmp_rule"
    return 0
  fi

  echo "Detected rootless Docker GID ${mapped_gid}; applying scoped (0660) USB UPS udev rules..."
  if run_root cp "$tmp_rule" "$rule_file" && run_root chmod 644 "$rule_file"; then
    run_root udevadm control --reload-rules 2>/dev/null || true
    run_root udevadm trigger --subsystem-match=usb 2>/dev/null || true
    UDEV_UPDATED=1
    echo "  [OK] Updated $rule_file (GROUP=${mapped_gid}, MODE=0660)"
  else
    echo "  [WARN] Could not write $rule_file; USB HID drivers may lack write permission." >&2
  fi
  rm -f "$tmp_rule"
}

detect_timezone() {
  if command -v timedatectl >/dev/null 2>&1; then
    local tz
    tz="$(timedatectl show -p Timezone --value 2>/dev/null || true)"
    if [ -n "$tz" ]; then
      echo "$tz"
      return
    fi
  fi
  if [ -f /etc/timezone ]; then
    local tz
    tz="$(tr -d ' \t\r\n' < /etc/timezone 2>/dev/null || true)"
    if [ -n "$tz" ]; then
      echo "$tz"
      return
    fi
  fi
  echo "UTC"
}

is_port_in_use() {
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -qE ":${port}[[:space:]]" && return 0
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | grep -qE ":${port}[[:space:]]" && return 0
  fi
  return 1
}

read_env_var() {
  local key="$1"
  local default_val="${2:-}"
  local env_file="${3:-.env}"
  if [ ! -f "$env_file" ]; then
    printf "%s" "$default_val"
    return
  fi
  local line val
  line="$(grep -E "^[[:space:]]*${key}=" "$env_file" | tail -n 1 || true)"
  if [ -z "$line" ]; then
    printf "%s" "$default_val"
    return
  fi
  val="${line#*=}"
  val="$(printf "%s" "$val" | tr -d '\r')"
  if [[ "$val" =~ ^\".*\"$ ]] || [[ "$val" =~ ^\'.*\'$ ]]; then
    val="${val:1:${#val}-2}"
  fi
  printf "%s" "${val:-$default_val}"
}

set_env_var() {
  local key="$1"
  local val="$2"
  local env_file="${3:-.env}"
  val="$(printf "%s" "$val" | tr -d '\r\n')"
  if [ ! -f "$env_file" ]; then
    umask 077
    printf "%s=%s\n" "$key" "$val" > "$env_file"
    chmod 600 "$env_file" 2>/dev/null || true
    return
  fi
  local tmp_env
  tmp_env="$(mktemp)"
  awk -v k="$key" -v v="$val" '
    BEGIN { found = 0 }
    $0 ~ "^[[:space:]]*" k "=" {
      if (!found) {
        print k "=" v
        found = 1
      }
      next
    }
    { print }
    END {
      if (!found) {
        print k "=" v
      }
    }
  ' "$env_file" > "$tmp_env"
  mv "$tmp_env" "$env_file"
  chmod 600 "$env_file" 2>/dev/null || true
}

is_migration_pending() {
  if [ -f ".env" ] && grep -qiE "^[[:space:]]*WEBNUT_NUT_ACTIVE[[:space:]]*=[[:space:]]*(false|0|no)[[:space:]]*$" ".env"; then
    return 0
  fi
  return 1
}

HOST_NUT_DETECTED=0
HOST_NUT_FILES=()
HOST_NUT_SERVICES=()
HOST_NUT_PACKAGES=()
HOST_NUT_PKG_MGR=""

detect_host_nut() {
  HOST_NUT_DETECTED=0
  HOST_NUT_FILES=()
  HOST_NUT_SERVICES=()
  HOST_NUT_PACKAGES=()
  HOST_NUT_PKG_MGR=""

  local f
  if [ -d /etc/nut ]; then
    for f in nut.conf ups.conf upsd.conf upsd.users upsmon.conf; do
      if [ -e "/etc/nut/$f" ]; then
        HOST_NUT_FILES+=("$f")
      elif [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1 && sudo -n test -e "/etc/nut/$f" 2>/dev/null; then
        HOST_NUT_FILES+=("$f")
      fi
    done
  fi

  if command -v systemctl >/dev/null 2>&1; then
    local unit state
    for unit in nut-server.service nut-client.service nut-monitor.service nut-driver.target; do
      state="$(systemctl is-active "$unit" 2>/dev/null || true)"
      if [ "$state" = "active" ] || [ "$state" = "activating" ] || systemctl is-enabled "$unit" >/dev/null 2>&1; then
        HOST_NUT_SERVICES+=("$unit")
      fi
    done
    while IFS= read -r unit; do
      [ -n "$unit" ] && HOST_NUT_SERVICES+=("$unit")
    done < <(systemctl list-units --all --no-legend 'nut-driver@*.service' 2>/dev/null | awk '{print $1}' || true)
  fi

  if command -v dpkg-query >/dev/null 2>&1; then
    HOST_NUT_PKG_MGR="apt"
    local pkg status
    for pkg in nut nut-server nut-client nut-cgi nut-snmp nut-ipmi nut-xml nut-modbus nut-powerman-pdu nut-i2c; do
      status="$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true)"
      if [ "$status" = "install ok installed" ]; then
        HOST_NUT_PACKAGES+=("$pkg")
      fi
    done
  elif command -v rpm >/dev/null 2>&1; then
    if command -v dnf >/dev/null 2>&1; then
      HOST_NUT_PKG_MGR="dnf"
    elif command -v yum >/dev/null 2>&1; then
      HOST_NUT_PKG_MGR="yum"
    fi
    local pkg
    for pkg in nut nut-client nut-cgi nut-xml; do
      if rpm -q "$pkg" >/dev/null 2>&1; then
        HOST_NUT_PACKAGES+=("$pkg")
      fi
    done
  fi

  if [ "${#HOST_NUT_FILES[@]}" -gt 0 ] || [ "${#HOST_NUT_SERVICES[@]}" -gt 0 ] || [ "${#HOST_NUT_PACKAGES[@]}" -gt 0 ]; then
    HOST_NUT_DETECTED=1
  fi
}

import_host_nut_configs() {
  local stamp backup_dir copied_count f src dst
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  backup_dir="./data/nut/.host_nut_backup/${stamp}"
  mkdir -p "./data/nut" "$backup_dir"
  copied_count=0

  echo ""
  echo "--- Importing Host NUT Configs from /etc/nut ---"
  if [ ! -d /etc/nut ]; then
    echo "  /etc/nut directory not found; WEBNUT will generate default configs."
    return 0
  fi

  local cur_uid cur_gid
  cur_uid="$(id -u)"
  cur_gid="$(id -g)"

  for f in nut.conf ups.conf upsd.conf upsd.users upsmon.conf; do
    src="/etc/nut/$f"
    dst="./data/nut/$f"
    if [ -r "$src" ]; then
      cp -f "$src" "${backup_dir}/${f}"
      cp -f "$src" "$dst"
      chmod 640 "$dst" "${backup_dir}/${f}" 2>/dev/null || true
      echo "  [OK] Imported $f"
      copied_count=$((copied_count + 1))
    elif run_root test -f "$src" 2>/dev/null; then
      run_root cp -f "$src" "${backup_dir}/${f}"
      run_root cp -f "$src" "$dst"
      run_root chown "${cur_uid}:${cur_gid}" "$dst" "${backup_dir}/${f}" 2>/dev/null || true
      chmod 640 "$dst" "${backup_dir}/${f}" 2>/dev/null || true
      echo "  [OK] Imported $f (via sudo)"
      copied_count=$((copied_count + 1))
    fi
  done

  if [ "$copied_count" -gt 0 ]; then
    echo "  Imported ${copied_count} file(s) into $INSTALL_DIR/data/nut/"
    echo "  Untouched backup saved to: $INSTALL_DIR/${backup_dir#./}"
  else
    echo "  No readable NUT config files found in /etc/nut."
  fi
}

run_env_wizard() {
  local staged_migration="${1:-0}"
  local default_tz in_tz in_web in_nut use_anyway
  default_tz="$(detect_timezone)"
  while true; do
    read_tty "Timezone (TZ) [${default_tz}]: " in_tz
    TZ_VAL="${in_tz:-$default_tz}"
    if [[ "$TZ_VAL" =~ ^[A-Za-z0-9/_+-]+$ ]]; then
      break
    fi
    echo "  Invalid timezone format. Use characters like UTC or Australia/Sydney."
  done

  while true; do
    read_tty "Web UI Port (WEB_PORT) [8765]: " in_web
    WEB_PORT_VAL="${in_web:-8765}"
    if ! [[ "$WEB_PORT_VAL" =~ ^[0-9]+$ ]] || [ "$WEB_PORT_VAL" -lt 1 ] || [ "$WEB_PORT_VAL" -gt 65535 ]; then
      echo "  Invalid port number. Enter 1-65535."
      continue
    fi
    if is_port_in_use "$WEB_PORT_VAL"; then
      echo "  Warning: Port $WEB_PORT_VAL appears to be in use on this host."
      read_tty "  Use $WEB_PORT_VAL anyway? [y/N]: " use_anyway
      [ "${use_anyway:-N}" = "y" ] || [ "${use_anyway:-N}" = "Y" ] || continue
    fi
    break
  done

  while true; do
    read_tty "NUT Server Port (NUT_PORT) [3493]: " in_nut
    NUT_PORT_VAL="${in_nut:-3493}"
    if ! [[ "$NUT_PORT_VAL" =~ ^[0-9]+$ ]] || [ "$NUT_PORT_VAL" -lt 1 ] || [ "$NUT_PORT_VAL" -gt 65535 ]; then
      echo "  Invalid port number. Enter 1-65535."
      continue
    fi
    if is_port_in_use "$NUT_PORT_VAL"; then
      if [ "$staged_migration" -eq 1 ]; then
        echo "  Note: Port $NUT_PORT_VAL is currently used by host NUT — WEBNUT will not bind it until Phase 2 cutover."
      else
        echo "  Warning: Port $NUT_PORT_VAL is already in use (if host nut-server is running, stop it or choose another port)."
        read_tty "  Use $NUT_PORT_VAL anyway? [y/N]: " use_anyway
        [ "${use_anyway:-N}" = "y" ] || [ "${use_anyway:-N}" = "Y" ] || continue
      fi
    fi
    break
  done

  local nut_active_val="true"
  local ip_checker_val="false"
  if [ "$staged_migration" -eq 1 ]; then
    nut_active_val="false"
    local in_ip_checker=""
    read_tty "Enable Active IP Checker during migration mode (manual-only LAN IP/hostname scan)? [y/N]: " in_ip_checker
    if [ "${in_ip_checker:-N}" = "y" ] || [ "${in_ip_checker:-N}" = "Y" ]; then
      ip_checker_val="true"
    fi
  fi

  (
    umask 077
    cat > .env << EOF
TZ=${TZ_VAL}
WEB_PORT=${WEB_PORT_VAL}
NUT_PORT=${NUT_PORT_VAL}
WEBNUT_NUT_ACTIVE=${nut_active_val}
WEBNUT_IP_CHECKER_ENABLED=${ip_checker_val}
EOF
  )
  chmod 600 .env 2>/dev/null || true
  echo "Created $INSTALL_DIR/.env (WEBNUT_NUT_ACTIVE=${nut_active_val}, WEBNUT_IP_CHECKER_ENABLED=${ip_checker_val})"
}

pull_repo_updates() {
  echo "Fetching updates from origin/main..."
  git fetch origin main --quiet || git fetch origin --quiet
  if git pull --ff-only origin main; then
    return 0
  fi
  echo ""
  echo "Fast-forward pull encountered local modifications to tracked files."
  echo "Note: .env, docker-compose.override.yml, and ./data/ are untracked and will be preserved."
  local reset_choice="N"
  if [ "$AUTO_UPDATE" -eq 1 ]; then
    reset_choice="Y"
  else
    read_tty "Reset tracked files to origin/main? [y/N]: " reset_choice
  fi
  if [ "${reset_choice:-N}" = "y" ] || [ "${reset_choice:-N}" = "Y" ]; then
    git reset --hard origin/main
  else
    echo "Update aborted; resolve local git state manually." >&2
    exit 1
  fi
}

complete_nut_migration() {
  echo ""
  echo "=========================================================="
  echo "  WEBNUT Phase 2: Complete Native NUT Migration"
  echo "=========================================================="

  detect_host_nut

  if [ "${#HOST_NUT_SERVICES[@]}" -gt 0 ]; then
    echo "  Host NUT services to stop & disable: ${HOST_NUT_SERVICES[*]}"
  else
    echo "  Host NUT services: none currently active/enabled"
  fi

  if [ "${#HOST_NUT_PACKAGES[@]}" -gt 0 ]; then
    echo "  Host NUT packages to remove (${HOST_NUT_PKG_MGR}): ${HOST_NUT_PACKAGES[*]}"
  else
    echo "  Host NUT packages: none installed"
  fi

  if [ -d "./data/nut/.host_nut_backup" ]; then
    echo "  Host NUT config backup: $INSTALL_DIR/data/nut/.host_nut_backup/"
  fi
  echo ""

  local confirm_cutover=""
  read_tty "Stop/remove host NUT and activate WEBNUT NUT now? [y/N]: " confirm_cutover
  if [ "${confirm_cutover:-N}" != "y" ] && [ "${confirm_cutover:-N}" != "Y" ]; then
    echo "Migration cutover cancelled. WEBNUT remains in NUT inactive mode."
    exit 0
  fi

  # 1. Stop and disable host NUT systemd services
  if command -v systemctl >/dev/null 2>&1; then
    echo ""
    echo "--- Step 1: Stopping & disabling host NUT services ---"
    local unit
    for unit in nut-monitor.service nut-client.service nut-server.service nut-driver.target "${HOST_NUT_SERVICES[@]}"; do
      [ -n "$unit" ] || continue
      run_root systemctl stop "$unit" 2>/dev/null || true
      run_root systemctl disable "$unit" 2>/dev/null || true
    done
  fi

  # 2. Remove host NUT packages
  if [ "${#HOST_NUT_PACKAGES[@]}" -gt 0 ]; then
    echo ""
    echo "--- Step 2: Removing native host NUT packages ---"
    if [ "$HOST_NUT_PKG_MGR" = "apt" ]; then
      run_root apt-get remove -y "${HOST_NUT_PACKAGES[@]}"
      local purge_choice=""
      read_tty "Also purge host /etc/nut config files? (Backup is kept in ./data/nut/.host_nut_backup/) [y/N]: " purge_choice
      if [ "${purge_choice:-N}" = "y" ] || [ "${purge_choice:-N}" = "Y" ]; then
        run_root apt-get purge -y "${HOST_NUT_PACKAGES[@]}"
      fi
      run_root apt-get autoremove -y 2>/dev/null || true
    elif [ "$HOST_NUT_PKG_MGR" = "dnf" ]; then
      run_root dnf remove -y "${HOST_NUT_PACKAGES[@]}"
    elif [ "$HOST_NUT_PKG_MGR" = "yum" ]; then
      run_root yum remove -y "${HOST_NUT_PACKAGES[@]}"
    fi
  fi

  # 3. Verify NUT_PORT is free
  local nut_port_val="3493"
  local web_port_val="8765"
  if [ -f ".env" ]; then
    nut_port_val="$(read_env_var "NUT_PORT" "3493" ".env")"
    web_port_val="$(read_env_var "WEB_PORT" "8765" ".env")"
  fi

  sleep 1
  if is_port_in_use "$nut_port_val"; then
    echo ""
    echo "Warning: Port ${nut_port_val} still appears to be in use on this host."
    echo "Check with 'sudo ss -ltnp | grep :${nut_port_val}' if WEBNUT fails to bind it."
  fi

  # 4. Flip WEBNUT_NUT_ACTIVE=true, disable migration-only IP checker, and restart container
  echo ""
  echo "--- Step 3: Activating NUT inside WEBNUT ---"
  set_env_var "WEBNUT_NUT_ACTIVE" "true" ".env"
  set_env_var "WEBNUT_IP_CHECKER_ENABLED" "false" ".env"
  ensure_usb_ups_udev_permissions
  run_docker compose up -d --force-recreate

  echo "Waiting for WEBNUT API on port ${web_port_val}..."
  local health_ok=0
  local nut_active_ok=0
  local health_body=""
  for _ in $(seq 1 45); do
    health_body="$(curl -fsS "http://127.0.0.1:${web_port_val}/api/health" 2>/dev/null || true)"
    if [ -n "$health_body" ]; then
      health_ok=1
      if echo "$health_body" | grep -q '"nut_active"[[:space:]]*:[[:space:]]*true'; then
        nut_active_ok=1
      fi
      break
    fi
    sleep 1
  done

  local host_ip
  host_ip="$(hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")"
  echo ""
  echo "=========================================================="
  if [ "$health_ok" -eq 1 ] && [ "$nut_active_ok" -eq 1 ]; then
    echo "  Migration Complete! WEBNUT NUT is now ACTIVE."
  elif [ "$health_ok" -eq 1 ]; then
    echo "  WEBNUT is UP (check UI/logs to verify NUT activation)."
  else
    echo "  WEBNUT restarted (still initializing)."
  fi
  echo "  Web UI: http://${host_ip}:${web_port_val}"
  echo "  The red inactive-NUT banner is now cleared."
  echo "=========================================================="
  exit 0
}

echo "=========================================================="
echo "  WEBNUT — Unified NUT & WOLNUT Web Manager Installer"
echo "=========================================================="
echo ""

ensure_prerequisites

# Locate existing installation or choose target directory
INSTALL_DIR=""
IS_EXISTING=0

if [ -n "$TARGET_DIR_ARG" ]; then
  INSTALL_DIR="$TARGET_DIR_ARG"
elif [ -f "$PWD/docker-compose.yml" ] && [ -f "$PWD/backend/app/main.py" ]; then
  INSTALL_DIR="$PWD"
elif { [ "$AUTO_UPDATE" -eq 1 ] || [ "$COMPLETE_MIGRATION" -eq 1 ]; } && [ -d "$DEFAULT_DIR/.git" ]; then
  INSTALL_DIR="$DEFAULT_DIR"
else
  local_dir=""
  read_tty "Install / existing WEBNUT directory [${DEFAULT_DIR}]: " local_dir
  INSTALL_DIR="${local_dir:-$DEFAULT_DIR}"
fi

if [ -d "$INSTALL_DIR/.git" ] && [ -f "$INSTALL_DIR/docker-compose.yml" ]; then
  IS_EXISTING=1
elif [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
  echo "Error: Directory '$INSTALL_DIR' already exists and is not a WEBNUT git repository." >&2
  exit 1
fi

STAGED_MIGRATION=0

if [ "$IS_EXISTING" -eq 1 ]; then
  cd "$INSTALL_DIR"

  if [ "$COMPLETE_MIGRATION" -eq 1 ]; then
    complete_nut_migration
  fi

  if [ "${WEBNUT_POST_PULL_UPDATE:-0}" != "1" ] && [ "${WEBNUT_POST_PULL_RECONFIG:-0}" != "1" ]; then
    LOCAL_VER="unknown"
    [ -f VERSION ] && LOCAL_VER="$(tr -d ' \t\r\n' < VERSION)"
    git fetch origin main --quiet 2>/dev/null || true
    REMOTE_VER="$(git show origin/main:VERSION 2>/dev/null | tr -d ' \t\r\n' || echo "unknown")"

    echo "Found existing WEBNUT installation at: $INSTALL_DIR"
    echo "  Installed version: v${LOCAL_VER}"
    echo "  Latest on GitHub:  v${REMOTE_VER}"
    if is_migration_pending; then
      echo "  Status:            NUT INACTIVE (Staged Migration Mode — Phase 2 pending)"
    fi
    echo ""
  fi

  ACTION="U"
  if [ "${WEBNUT_POST_PULL_UPDATE:-0}" = "1" ] || [ "$AUTO_UPDATE" -eq 1 ]; then
    ACTION="U"
  elif [ "${WEBNUT_POST_PULL_RECONFIG:-0}" = "1" ] || [ "$FORCE_RECONFIGURE" -eq 1 ]; then
    ACTION="R"
  elif is_migration_pending; then
    echo "Choose an action:"
    echo "  [C] Complete NUT Migration (stop/remove host NUT & activate WEBNUT) [Recommended]"
    echo "  [U] Update WEBNUT in-place (keeps current migration mode & .env)"
    echo "  [R] Update & Reconfigure (.env + USB/Serial wizard)"
    echo "  [A] Add/Configure USB or USB-Serial adapter only"
    read_tty "Select [C/u/r/a]: " ACTION
    ACTION="${ACTION:-C}"
  else
    echo "Choose an action:"
    echo "  [U] Update WEBNUT in-place (preserves .env, data/, and USB passthrough)"
    echo "  [R] Update & Reconfigure (.env + USB/Serial wizard)"
    echo "  [A] Add/Configure USB or USB-Serial adapter only"
    read_tty "Select [U/r/a]: " ACTION
    ACTION="${ACTION:-U}"
  fi

  case "$ACTION" in
    c|C)
      complete_nut_migration
      ;;
    a|A)
      chmod +x scripts/add-usb-serial.sh 2>/dev/null || true
      bash "$INSTALL_DIR/scripts/add-usb-serial.sh" --compose-dir "$INSTALL_DIR"
      exit 0
      ;;
    r|R)
      if [ "${WEBNUT_POST_PULL_RECONFIG:-0}" != "1" ]; then
        BEFORE_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
        pull_repo_updates
        AFTER_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
        chmod +x scripts/install.sh scripts/add-usb-serial.sh docker/entrypoint.sh 2>/dev/null || true
        if [ -n "$BEFORE_HEAD" ] && [ -n "$AFTER_HEAD" ] && [ "$BEFORE_HEAD" != "$AFTER_HEAD" ] && [ -f "$INSTALL_DIR/scripts/install.sh" ]; then
          echo "Reloading updated installer script (${BEFORE_HEAD:0:7} -> ${AFTER_HEAD:0:7})..."
          WEBNUT_POST_PULL_RECONFIG=1 exec bash "$INSTALL_DIR/scripts/install.sh" --reconfigure --dir "$INSTALL_DIR"
        fi
      fi
      detect_host_nut
      if [ "$HOST_NUT_DETECTED" -eq 1 ]; then
        echo ""
        echo "Existing native NUT installation detected on this host:"
        [ "${#HOST_NUT_FILES[@]}" -gt 0 ] && echo "  Config files (/etc/nut): ${HOST_NUT_FILES[*]}"
        [ "${#HOST_NUT_SERVICES[@]}" -gt 0 ] && echo "  Active/enabled services: ${HOST_NUT_SERVICES[*]}"
        [ "${#HOST_NUT_PACKAGES[@]}" -gt 0 ] && echo "  Installed packages:      ${HOST_NUT_PACKAGES[*]}"
        echo ""
        mig_choice=""
        read_tty "Import /etc/nut configs and run in Staged Migration Mode (NUT inactive)? [Y/n]: " mig_choice
        if [ "${mig_choice:-Y}" != "n" ] && [ "${mig_choice:-Y}" != "N" ]; then
          STAGED_MIGRATION=1
          import_host_nut_configs
        fi
      fi
      echo ""
      echo "--- Step 1: Environment Configuration (.env) ---"
      run_env_wizard "$STAGED_MIGRATION"
      echo ""
      echo "--- Step 2: USB / USB-Serial UPS Hardware Setup ---"
      read_tty "Configure a USB / USB-Serial UPS adapter now? [Y/n]: " setup_usb
      if [ "${setup_usb:-Y}" != "n" ] && [ "${setup_usb:-Y}" != "N" ]; then
        bash "$INSTALL_DIR/scripts/add-usb-serial.sh" --from-installer --compose-dir "$INSTALL_DIR"
      fi
      ;;
    *)
      if [ "${WEBNUT_POST_PULL_UPDATE:-0}" != "1" ]; then
        BEFORE_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
        pull_repo_updates
        AFTER_HEAD="$(git rev-parse HEAD 2>/dev/null || true)"
        chmod +x scripts/install.sh scripts/add-usb-serial.sh docker/entrypoint.sh 2>/dev/null || true
        if [ -n "$BEFORE_HEAD" ] && [ -n "$AFTER_HEAD" ] && [ "$BEFORE_HEAD" != "$AFTER_HEAD" ] && [ -f "$INSTALL_DIR/scripts/install.sh" ]; then
          echo "Reloading updated installer script (${BEFORE_HEAD:0:7} -> ${AFTER_HEAD:0:7})..."
          WEBNUT_POST_PULL_UPDATE=1 exec bash "$INSTALL_DIR/scripts/install.sh" --update --dir "$INSTALL_DIR"
        fi
      fi
      if [ ! -f ".env" ]; then
        cp -n .env.example .env 2>/dev/null || true
      fi
      ;;
  esac
else
  if [ "$COMPLETE_MIGRATION" -eq 1 ]; then
    echo "Error: --complete-migration requires an existing WEBNUT installation in '$INSTALL_DIR'." >&2
    exit 1
  fi

  echo "Cloning WEBNUT into $INSTALL_DIR..."
  git clone "$REPO_URL" "$INSTALL_DIR"
  cd "$INSTALL_DIR"
  chmod +x scripts/install.sh scripts/add-usb-serial.sh docker/entrypoint.sh 2>/dev/null || true

  detect_host_nut
  if [ "$HOST_NUT_DETECTED" -eq 1 ]; then
    echo ""
    echo "=========================================================="
    echo "  Existing Native NUT Installation Detected!"
    echo "=========================================================="
    [ "${#HOST_NUT_FILES[@]}" -gt 0 ] && echo "  Config files (/etc/nut): ${HOST_NUT_FILES[*]}"
    [ "${#HOST_NUT_SERVICES[@]}" -gt 0 ] && echo "  Active/enabled services: ${HOST_NUT_SERVICES[*]}"
    [ "${#HOST_NUT_PACKAGES[@]}" -gt 0 ] && echo "  Installed packages:      ${HOST_NUT_PACKAGES[*]}"
    echo ""
    echo "How would you like to install WEBNUT?"
    echo "  [M] Staged Migration Mode (Recommended)"
    echo "      - Copies /etc/nut/* into WEBNUT (with a full backup)"
    echo "      - Boots WEBNUT with NUT INACTIVE (no USB/port 3493 conflict)"
    echo "      - Keeps your existing host NUT running while you configure WEBNUT"
    echo "      - Re-run this script later to remove host NUT & activate WEBNUT"
    echo "  [N] Normal Install (skip migration; stop host NUT yourself if on port 3493)"
    mig_mode=""
    read_tty "Select [M/n]: " mig_mode
    if [ "${mig_mode:-M}" != "n" ] && [ "${mig_mode:-M}" != "N" ]; then
      STAGED_MIGRATION=1
      import_host_nut_configs
    fi
  fi

  echo ""
  echo "--- Step 1: Environment Configuration (.env) ---"
  run_env_wizard "$STAGED_MIGRATION"

  echo ""
  echo "--- Step 2: USB / USB-Serial UPS Hardware Setup ---"
  if [ "$STAGED_MIGRATION" -eq 1 ]; then
    echo "Note: Your host NUT currently holds any connected USB UPS; you can still set up udev rules now or later."
  fi
  setup_usb=""
  read_tty "Would you like to plug in and configure a USB / USB-Serial UPS now? [Y/n]: " setup_usb
  if [ "${setup_usb:-Y}" != "n" ] && [ "${setup_usb:-Y}" != "N" ]; then
    bash "$INSTALL_DIR/scripts/add-usb-serial.sh" --from-installer --compose-dir "$INSTALL_DIR"
  else
    echo "Skipping USB-Serial wizard. You can add USB/Serial adapters later anytime with:"
    echo "  cd \"$INSTALL_DIR\" && ./scripts/add-usb-serial.sh"
  fi
fi

# Read WEB_PORT and WEBNUT_NUT_ACTIVE for health check & summary
WEB_PORT_VAL="8765"
NUT_ACTIVE_VAL="true"
if [ -f ".env" ]; then
  chmod 600 .env 2>/dev/null || true
  WEB_PORT_VAL="$(read_env_var "WEB_PORT" "8765" ".env")"
  NUT_ACTIVE_VAL="$(read_env_var "WEBNUT_NUT_ACTIVE" "true" ".env")"
fi

ensure_usb_ups_udev_permissions

echo ""
echo "--- Building & Starting WEBNUT ---"
run_docker compose up -d --build --force-recreate

echo "Waiting for WEBNUT API on port ${WEB_PORT_VAL}..."
HEALTH_OK=0
for _ in $(seq 1 45); do
  if curl -fsS "http://127.0.0.1:${WEB_PORT_VAL}/api/health" >/dev/null 2>&1; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done

NEW_VER="unknown"
[ -f VERSION ] && NEW_VER="$(tr -d ' \t\r\n' < VERSION)"
HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo "localhost")"

echo ""
echo "=========================================================="
if [ "$HEALTH_OK" -eq 1 ]; then
  echo "  WEBNUT v${NEW_VER} is UP and healthy!"
else
  echo "  WEBNUT v${NEW_VER} container started (still initializing)."
fi
echo "  Web UI: http://${HOST_IP}:${WEB_PORT_VAL}"
if is_migration_pending; then
  echo ""
  echo "  MODE: NUT INACTIVE (Staged Migration — Phase 1 Complete)"
  echo "  - A red banner will appear in the Web UI while NUT is inactive."
  echo "  - Your existing host NUT remains active and untouched."
  echo "  - Configure Hosts, Alerts, Recovery & NUT configs in the UI."
  echo "  - When ready to remove host NUT & activate WEBNUT, run:"
  echo "      cd \"$INSTALL_DIR\" && ./scripts/install.sh --complete-migration"
else
  echo "  Add USB/Serial adapters later: cd \"$INSTALL_DIR\" && ./scripts/add-usb-serial.sh"
  echo "  One-line update anytime:       curl -fsSL https://raw.githubusercontent.com/PiexlPuck/WEBNUT/main/scripts/install.sh | bash -s -- --update"
fi
echo "=========================================================="
