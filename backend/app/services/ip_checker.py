"""Manual-only Active IP Checker service (hostname + IP persistence in SQLite)."""

from __future__ import annotations

import asyncio
import ipaddress
import re
import shutil
import socket
from typing import Awaitable, Callable

from app.database import Database, utc_now_iso
from app.models.schemas import DiscoveredIpEntry, IpCheckerScanResponse
from app.services.event_log import EventLogService
from app.wol.network import check_host_reachable

PingFn = Callable[[str, str, int | None, float], Awaitable[bool]]
HostnameFn = Callable[[str, float], Awaitable[str]]

_IP_ADDR_RE = re.compile(r"\binet\s+(\d+\.\d+\.\d+\.\d+/\d+)")


async def detect_local_subnets() -> list[str]:
    """Detect local non-loopback IPv4 LAN CIDRs to pre-fill the scan input."""
    subnets: list[str] = []
    seen: set[str] = set()

    if shutil.which("ip") is not None:
        try:
            proc = await asyncio.create_subprocess_exec(
                "ip",
                "-4",
                "-o",
                "addr",
                "show",
                "scope",
                "global",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=3.0)
            for match in _IP_ADDR_RE.finditer(stdout.decode("utf-8", errors="replace")):
                try:
                    iface = ipaddress.ip_interface(match.group(1))
                    if iface.ip.is_loopback or iface.ip.is_link_local:
                        continue
                    net_str = str(iface.network)
                    if net_str not in seen:
                        seen.add(net_str)
                        subnets.append(net_str)
                except ValueError:
                    continue
        except Exception:
            pass

    if not subnets:
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            try:
                sock.connect(("8.8.8.8", 80))
                local_ip = sock.getsockname()[0]
            finally:
                sock.close()
            ip_obj = ipaddress.IPv4Address(local_ip)
            if not ip_obj.is_loopback and not ip_obj.is_link_local:
                net_str = str(ipaddress.ip_network(f"{local_ip}/24", strict=False))
                subnets.append(net_str)
        except Exception:
            pass

    return subnets


async def resolve_hostname(ip: str, timeout: float = 1.5) -> str:
    """Resolve reverse DNS hostname for an IPv4 address, returning '' on miss."""
    loop = asyncio.get_running_loop()

    def _lookup() -> str:
        try:
            host, _, _ = socket.gethostbyaddr(ip)
            cleaned = str(host or "").strip().rstrip(".")
            if not cleaned or cleaned == ip:
                return ""
            return cleaned
        except Exception:
            return ""

    try:
        return await asyncio.wait_for(loop.run_in_executor(None, _lookup), timeout=timeout)
    except Exception:
        return ""


def _ip_sort_key(row: dict) -> tuple[int, str]:
    ip_str = str(row.get("ip_address") or "")
    try:
        return (int(ipaddress.IPv4Address(ip_str)), ip_str)
    except ValueError:
        return (0, ip_str)


class ActiveIpCheckerService:
    """Manual-only subnet ping + reverse DNS scanner. Never runs automatically."""

    def __init__(
        self,
        db: Database,
        event_log: EventLogService,
        ping_fn: PingFn = check_host_reachable,
        hostname_fn: HostnameFn = resolve_hostname,
    ) -> None:
        self.db = db
        self.event_log = event_log
        self.ping_fn = ping_fn
        self.hostname_fn = hostname_fn
        self._scan_lock = asyncio.Lock()
        self.scanning: bool = False
        self.last_scan_at: str | None = None
        self.last_scan_subnet: str | None = None

    async def list_entries(self) -> list[DiscoveredIpEntry]:
        rows = await self.db.fetch_all(
            "SELECT id, ip_address, hostname, first_seen_at, last_seen_at FROM discovered_ips"
        )
        rows.sort(key=_ip_sort_key)
        return [
            DiscoveredIpEntry(
                id=int(r["id"]),
                ip_address=str(r["ip_address"]),
                hostname=str(r.get("hostname") or ""),
                first_seen_at=str(r["first_seen_at"]),
                last_seen_at=str(r["last_seen_at"]),
            )
            for r in rows
        ]

    async def count_entries(self) -> int:
        row = await self.db.fetch_one("SELECT COUNT(*) AS cnt FROM discovered_ips")
        return int(row["cnt"]) if row else 0

    async def delete_entry(self, entry_id: int) -> bool:
        async with self.db.lock:
            cur = await self.db.conn.execute(
                "DELETE FROM discovered_ips WHERE id = ?",
                (entry_id,),
            )
            await self.db.conn.commit()
            return (cur.rowcount or 0) > 0

    async def clear_entries(self) -> int:
        async with self.db.lock:
            cur = await self.db.conn.execute("DELETE FROM discovered_ips")
            await self.db.conn.commit()
            return int(cur.rowcount or 0)

    async def scan_subnet(self, subnet_cidr: str) -> IpCheckerScanResponse:
        raw_subnet = subnet_cidr.strip()
        try:
            net = ipaddress.ip_network(raw_subnet, strict=False)
        except ValueError as exc:
            raise ValueError(f"Invalid CIDR subnet '{raw_subnet}': {exc}") from exc

        if not isinstance(net, ipaddress.IPv4Network):
            raise ValueError("Only IPv4 CIDR subnets are supported.")
        if net.prefixlen < 22:
            raise ValueError(
                f"Subnet /{net.prefixlen} is too large ({net.num_addresses} addresses). "
                "Maximum supported range is /22 (1,024 addresses)."
            )

        if self._scan_lock.locked():
            raise RuntimeError("An active IP scan is already running.")

        targets = [str(net.network_address)] if net.prefixlen == 32 else [str(ip) for ip in net.hosts()]

        async with self._scan_lock:
            self.scanning = True
            try:
                ping_sem = asyncio.Semaphore(48)

                async def _probe(ip_str: str) -> str | None:
                    async with ping_sem:
                        alive = await self.ping_fn(ip_str, "icmp", None, 1.0)
                        return ip_str if alive else None

                probe_results = await asyncio.gather(*(_probe(ip) for ip in targets))
                active_ips = [ip for ip in probe_results if ip is not None]

                dns_sem = asyncio.Semaphore(32)

                async def _lookup(ip_str: str) -> tuple[str, str]:
                    async with dns_sem:
                        hostname = await self.hostname_fn(ip_str, 1.5)
                        return ip_str, hostname

                resolved = await asyncio.gather(*(_lookup(ip) for ip in active_ips))
                now = utc_now_iso()

                async with self.db.lock:
                    for ip_str, hostname in resolved:
                        await self.db.conn.execute(
                            """
                            INSERT INTO discovered_ips (ip_address, hostname, first_seen_at, last_seen_at)
                            VALUES (?, ?, ?, ?)
                            ON CONFLICT(ip_address) DO UPDATE SET
                                hostname = CASE
                                    WHEN excluded.hostname != '' THEN excluded.hostname
                                    ELSE discovered_ips.hostname
                                END,
                                last_seen_at = excluded.last_seen_at
                            """,
                            (ip_str, hostname, now, now),
                        )
                    await self.db.conn.commit()

                self.last_scan_at = now
                self.last_scan_subnet = str(net)

                await self.event_log.record(
                    "ip_checker",
                    "info",
                    "ip_checker_scan",
                    f"Manual Active IP scan on {net} found {len(resolved)} active host(s)",
                    {
                        "subnet": str(net),
                        "scanned_count": len(targets),
                        "active_count": len(resolved),
                    },
                )

                entries = await self.list_entries()
                return IpCheckerScanResponse(
                    subnet=str(net),
                    scanned_count=len(targets),
                    active_count=len(resolved),
                    scanned_at=now,
                    entries=entries,
                )
            finally:
                self.scanning = False
