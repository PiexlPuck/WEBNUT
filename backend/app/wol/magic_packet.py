"""Pure-Python Wake-on-LAN magic packet builder and multi-interface UDP broadcaster."""

from __future__ import annotations

import ipaddress
import logging
import re
import socket
import subprocess

from app.nut.client_config import detect_local_lan_ip

logger = logging.getLogger(__name__)

_HEX_MAC_RE = re.compile(r"^[0-9a-fA-F]{12}$")
_VIRTUAL_IFACE_PREFIXES = (
    "lo",
    "docker",
    "br-",
    "veth",
    "virbr",
    "cni",
    "flannel",
    "kube",
    "podman",
)


def normalize_mac(mac_address: str) -> str:
    """Validate and normalize a MAC address into AA:BB:CC:DD:EE:FF format."""
    cleaned = re.sub(r"[:\-.]", "", mac_address.strip())
    if not _HEX_MAC_RE.match(cleaned):
        raise ValueError(f"Invalid MAC address: '{mac_address}'")
    upper = cleaned.upper()
    return ":".join(upper[i : i + 2] for i in range(0, 12, 2))


def build_magic_packet(mac_address: str) -> bytes:
    """Construct a standard 102-byte Wake-on-LAN magic packet."""
    normalized = normalize_mac(mac_address)
    mac_bytes = bytes.fromhex(normalized.replace(":", ""))
    return b"\xff" * 6 + mac_bytes * 16


def parse_ip_addr_broadcasts(output: str) -> list[tuple[str, str]]:
    """Parse `ip -4 -o addr show up scope global` output into `(local_ip, broadcast_ip)` pairs."""
    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for raw_line in output.splitlines():
        parts = raw_line.split()
        if len(parts) < 4 or "inet" not in parts:
            continue
        iface = parts[1].rstrip(":").split("@", 1)[0].lower()
        if any(iface == p or iface.startswith(p) for p in _VIRTUAL_IFACE_PREFIXES if p == "lo") or any(
            iface.startswith(p) for p in _VIRTUAL_IFACE_PREFIXES if p != "lo"
        ):
            continue
        inet_idx = parts.index("inet")
        if inet_idx + 1 >= len(parts):
            continue
        inet_cidr = parts[inet_idx + 1]
        local_ip = inet_cidr.split("/", 1)[0].strip()
        if not local_ip or local_ip.startswith("127."):
            continue

        brd_ip = ""
        if "brd" in parts:
            brd_idx = parts.index("brd")
            if brd_idx + 1 < len(parts):
                brd_ip = parts[brd_idx + 1].strip()
        if not brd_ip and "/" in inet_cidr:
            try:
                brd_ip = str(ipaddress.IPv4Interface(inet_cidr).network.broadcast_address)
            except ValueError:
                brd_ip = ""

        if brd_ip:
            pair = (local_ip, brd_ip)
            if pair not in seen:
                seen.add(pair)
                pairs.append(pair)
    return pairs


def discover_lan_broadcasts() -> list[tuple[str | None, str]]:
    """Discover active physical/LAN `(local_ip, broadcast_ip)` pairs for directed WoL broadcasts."""
    try:
        proc = subprocess.run(
            ["ip", "-4", "-o", "addr", "show", "up", "scope", "global"],
            capture_output=True,
            text=True,
            timeout=2.0,
        )
        if proc.returncode == 0:
            parsed = parse_ip_addr_broadcasts(proc.stdout)
            if parsed:
                return [(lip, brd) for lip, brd in parsed]
    except Exception:
        pass

    local_ip = detect_local_lan_ip()
    if local_ip and not local_ip.startswith("127."):
        try:
            brd = str(ipaddress.IPv4Network(f"{local_ip}/24", strict=False).broadcast_address)
            return [(local_ip, brd)]
        except ValueError:
            pass
    return []


def send_wol_packet(
    mac_address: str,
    subnet_broadcast: str | None = None,
    port: int = 9,
) -> list[str]:
    """Broadcast a WoL magic packet across discovered LAN interfaces and UDP ports 9 & 7."""
    normalized = normalize_mac(mac_address)
    packet = build_magic_packet(normalized)
    ports = [port] if port == 7 else [port, 7]

    discovered = discover_lan_broadcasts()
    local_ips = list(dict.fromkeys(lip for lip, _ in discovered if lip))

    routes: list[tuple[str | None, str]] = []
    seen_routes: set[tuple[str | None, str]] = set()

    def _add_route(bind_ip: str | None, target_ip: str) -> None:
        cleaned_target = target_ip.strip()
        if not cleaned_target:
            return
        key = (bind_ip, cleaned_target)
        if key not in seen_routes:
            seen_routes.add(key)
            routes.append(key)

    _add_route(None, "255.255.255.255")
    for lip, brd in discovered:
        _add_route(lip, brd)
        if lip:
            _add_route(lip, "255.255.255.255")

    if subnet_broadcast and subnet_broadcast.strip():
        custom_bcast = subnet_broadcast.strip()
        _add_route(None, custom_bcast)
        for lip in local_ips:
            _add_route(lip, custom_bcast)

    sent_targets: list[str] = []
    seen_labels: set[str] = set()
    last_err: OSError | None = None

    for bind_ip, target_ip in routes:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
                if bind_ip:
                    sock.bind((bind_ip, 0))
                for p in ports:
                    for _ in range(2):
                        sock.sendto(packet, (target_ip, p))
                    label = f"{target_ip}:{p}"
                    if label not in seen_labels:
                        seen_labels.add(label)
                        sent_targets.append(label)
        except OSError as exc:
            last_err = exc
            logger.debug(
                "WoL broadcast via bind=%s to %s failed: %s",
                bind_ip or "default",
                target_ip,
                exc,
            )

    if not sent_targets and last_err is not None:
        raise last_err

    logger.info("Sent WoL magic packet for %s -> %s", normalized, ", ".join(sent_targets))
    return sent_targets
