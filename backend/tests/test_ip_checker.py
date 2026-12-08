"""Tests for the opt-in manual Active IP Checker (Migration Mode only)."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.ip_checker import router as ip_checker_router
from app.api.system import router as system_router
from app.services.ip_checker import ActiveIpCheckerService


@pytest.mark.asyncio
async def test_migration_v16_creates_discovered_ips_table(db):
    row = await db.fetch_one(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'discovered_ips'"
    )
    assert row is not None
    mig = await db.fetch_one("SELECT version FROM schema_migrations WHERE version = 16")
    assert mig is not None


@pytest.mark.asyncio
async def test_ip_checker_service_scan_upsert_and_numeric_sort(db, event_log):
    alive_set = {"192.168.100.10", "192.168.100.2", "192.168.100.100"}
    hostnames = {
        "192.168.100.10": "proxmox-backup.lan",
        "192.168.100.2": "router.lan",
        "192.168.100.100": "proxmox.lan",
    }

    async def fake_ping(ip: str, method: str = "icmp", port=None, timeout: float = 1.0) -> bool:
        return ip in alive_set

    async def fake_dns(ip: str, timeout: float = 1.5) -> str:
        return hostnames.get(ip, "")

    svc = ActiveIpCheckerService(db, event_log, ping_fn=fake_ping, hostname_fn=fake_dns)
    res1 = await svc.scan_subnet("192.168.100.0/29")

    assert res1.subnet == "192.168.100.0/29"
    assert res1.scanned_count == 6
    assert res1.active_count == 1
    assert [e.ip_address for e in res1.entries] == ["192.168.100.2"]
    assert res1.entries[0].hostname == "router.lan"

    # Scan full /25 covering .2, .10, .100; reverse DNS miss on .2 must preserve existing hostname
    hostnames["192.168.100.2"] = ""
    res2 = await svc.scan_subnet("192.168.100.0/25")

    assert res2.active_count == 3
    assert [(e.ip_address, e.hostname) for e in res2.entries] == [
        ("192.168.100.2", "router.lan"),
        ("192.168.100.10", "proxmox-backup.lan"),
        ("192.168.100.100", "proxmox.lan"),
    ]


@pytest.mark.asyncio
async def test_ip_checker_api_gating_and_crud(db, event_log):
    app = FastAPI()
    app.include_router(system_router)
    app.include_router(ip_checker_router)

    async def fake_ping(ip: str, method: str = "icmp", port=None, timeout: float = 1.0) -> bool:
        return ip == "192.168.100.25"

    async def fake_dns(ip: str, timeout: float = 1.5) -> str:
        return "nut-pi.lan" if ip == "192.168.100.25" else ""

    checker = ActiveIpCheckerService(db, event_log, ping_fn=fake_ping, hostname_fn=fake_dns)

    app.state.role = "main"
    app.state.db = db
    app.state.event_log = event_log
    app.state.ip_checker = checker

    client = TestClient(app)

    # 1. Blocked when nut_active=True even if ip_checker_enabled=True
    app.state.nut_active = True
    app.state.ip_checker_enabled = True
    assert client.get("/api/system/info").json()["ip_checker_enabled"] is False
    r_block_active = client.post("/api/ip-checker/scan", json={"subnet": "192.168.100.0/24"})
    assert r_block_active.status_code == 403
    assert "migration mode" in r_block_active.json()["detail"].lower()

    # 2. Blocked when nut_active=False and ip_checker_enabled=False
    app.state.nut_active = False
    app.state.ip_checker_enabled = False
    assert client.get("/api/system/info").json()["ip_checker_enabled"] is False
    r_block_disabled = client.post("/api/ip-checker/scan", json={"subnet": "192.168.100.0/24"})
    assert r_block_disabled.status_code == 403
    assert "disabled" in r_block_disabled.json()["detail"].lower()

    # 3. Allowed only when nut_active=False AND ip_checker_enabled=True
    app.state.ip_checker_enabled = True
    assert client.get("/api/system/info").json()["ip_checker_enabled"] is True

    # Reject oversized CIDR (/16)
    r_big = client.post("/api/ip-checker/scan", json={"subnet": "10.0.0.0/16"})
    assert r_big.status_code == 422

    # Valid manual scan
    r_scan = client.post("/api/ip-checker/scan", json={"subnet": "192.168.100.0/27"})
    assert r_scan.status_code == 200
    body = r_scan.json()
    assert body["active_count"] == 1
    assert body["entries"][0]["ip_address"] == "192.168.100.25"
    assert body["entries"][0]["hostname"] == "nut-pi.lan"

    entry_id = body["entries"][0]["id"]
    r_del = client.delete(f"/api/ip-checker/entries/{entry_id}")
    assert r_del.status_code == 200
    assert client.get("/api/ip-checker/entries").json() == []

    # Re-scan then clear all
    assert client.post("/api/ip-checker/scan", json={"subnet": "192.168.100.0/27"}).status_code == 200
    r_clear = client.delete("/api/ip-checker/entries")
    assert r_clear.status_code == 200
    assert r_clear.json()["deleted"] == 1
