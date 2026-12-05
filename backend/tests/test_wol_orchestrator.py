"""Tests for WoL magic packets, ARP parsing, host monitoring, and recovery state machine."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import pytest

from app.database import utc_now_iso
from app.notifications.dispatcher import NotificationDispatcher
from app.nut.client import NutTcpClient
from app.wol.magic_packet import (
    build_magic_packet,
    normalize_mac,
    parse_ip_addr_broadcasts,
    send_wol_packet,
)
from app.wol.monitor import HostMonitor
from app.wol.network import parse_ip_neigh, parse_proc_net_arp
from app.wol.orchestrator import RecoveryOrchestrator


def test_magic_packet_and_mac_normalization() -> None:
    assert normalize_mac("aa-bb-cc-dd-ee-ff") == "AA:BB:CC:DD:EE:FF"
    assert normalize_mac("aabb.ccdd.eeff") == "AA:BB:CC:DD:EE:FF"
    pkt = build_magic_packet("AA:BB:CC:DD:EE:FF")
    assert len(pkt) == 102
    assert pkt[:6] == b"\xff" * 6
    assert pkt[6:] == bytes.fromhex("AABBCCDDEEFF") * 16

    with pytest.raises(ValueError):
        normalize_mac("not-a-mac")


def test_arp_parsers() -> None:
    proc_arp = """IP address       HW type     Flags       HW address            Mask     Device
192.168.1.10     0x1         0x2         aa:bb:cc:11:22:33     *        eth0
192.168.1.20     0x1         0x0         00:00:00:00:00:00     *        eth0
"""
    assert parse_proc_net_arp(proc_arp, "192.168.1.10") == "AA:BB:CC:11:22:33"
    assert parse_proc_net_arp(proc_arp, "192.168.1.20") is None

    ip_neigh = "192.168.1.50 dev br0 lladdr de:ad:be:ef:00:01 REACHABLE\n"
    assert parse_ip_neigh(ip_neigh, "192.168.1.50") == "DE:AD:BE:EF:00:01"


async def _insert_host(
    db,
    *,
    name: str,
    ip: str,
    mac: str,
    priority: int = 10,
    stagger: int = 0,
    was_online: int = 1,
    always_wake: int = 0,
    boot_timeout: int = 1,
    retry_interval: int = 0,
    max_retries: int = 3,
) -> int:
    now = utc_now_iso()
    return await db.execute(
        """
        INSERT INTO hosts (
            name, ip_or_host, mac_address, boot_priority, stagger_delay_sec,
            check_method, boot_timeout_sec, retry_interval_sec, max_retries,
            always_wake, enabled, is_online, was_online_before_outage,
            created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'icmp', ?, ?, ?, ?, 1, ?, ?, ?, ?)
        """,
        (
            name,
            ip,
            mac,
            priority,
            stagger,
            boot_timeout,
            retry_interval,
            max_retries,
            always_wake,
            was_online,
            was_online,
            now,
            now,
        ),
    )


def _snapshot(status: str, charge: float = 100.0) -> dict:
    return {
        "connected": True,
        "error": None,
        "updated_at": utc_now_iso(),
        "ups_list": [
            {
                "name": "ups1",
                "description": "Test UPS",
                "status": status,
                "status_tokens": status.split(),
                "battery_charge": charge,
                "battery_runtime": 1200.0,
                "ups_load": 20.0,
                "input_voltage": 120.0 if "OL" in status else 0.0,
                "output_voltage": 120.0,
                "ups_mfr": "APC",
                "ups_model": "Test",
                "raw_vars": {},
            }
        ],
    }


@pytest.mark.asyncio
async def test_ob_to_ol_recovery_stagger_and_pre_outage_filter(db, event_log) -> None:
    # host1 was online, host2 was offline (should NOT wake), host3 offline but always_wake=1
    await _insert_host(
        db,
        name="nas",
        ip="10.0.0.10",
        mac="AA:BB:CC:00:00:01",
        priority=1,
        was_online=1,
        boot_timeout=1,
        max_retries=2,
    )
    await _insert_host(
        db,
        name="workstation",
        ip="10.0.0.20",
        mac="AA:BB:CC:00:00:02",
        priority=2,
        was_online=0,
        always_wake=0,
    )
    await _insert_host(
        db,
        name="proxmox",
        ip="10.0.0.30",
        mac="AA:BB:CC:00:00:03",
        priority=3,
        was_online=0,
        always_wake=1,
        boot_timeout=1,
        max_retries=2,
    )

    await db.execute(
        "UPDATE orchestrator_config SET min_battery_charge = 25.0, stability_hold_sec = 0 WHERE id = 1"
    )

    sent_packets: list[str] = []
    online_ips: set[str] = set()

    def fake_wol(mac: str, _bcast: str | None) -> list[str]:
        sent_packets.append(mac)
        # Host comes online after magic packet is dispatched
        if mac == "AA:BB:CC:00:00:01":
            online_ips.add("10.0.0.10")
        elif mac == "AA:BB:CC:00:00:03":
            online_ips.add("10.0.0.30")
        return ["255.255.255.255:9"]

    async def fake_reach(ip: str, _m: str, _p: int | None, _t: float) -> bool:
        return ip in online_ips

    dispatcher = NotificationDispatcher(db, event_log)
    orch = RecoveryOrchestrator(
        db,
        NutTcpClient(),
        dispatcher,
        event_log,
        reachability_fn=fake_reach,
        wol_sender=fake_wol,
        check_poll_step=0.02,
    )

    # 1. UPS goes On Battery -> freezes snapshot
    await orch.evaluate_telemetry(_snapshot("OB DISCHRG", charge=80.0))
    st = await orch.get_state()
    assert st.state == "ON_BATTERY"
    assert st.snapshot_frozen is True

    # Verify HostMonitor does NOT overwrite was_online_before_outage while frozen
    monitor = HostMonitor(db, reachability_fn=fake_reach)
    await monitor.poll_once()
    nas_row = await db.fetch_one("SELECT is_online, was_online_before_outage FROM hosts WHERE name = 'nas'")
    assert nas_row["is_online"] == 0
    assert nas_row["was_online_before_outage"] == 1

    # 2. Power returns OL, but battery charge too low (15% < 25%) -> stay ON_BATTERY
    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=15.0))
    assert (await orch.get_state()).state == "ON_BATTERY"
    assert sent_packets == []

    # 3. Battery charge reaches 30% >= 25% -> triggers recovery
    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=30.0))
    assert orch._recovery_task is not None
    await orch._recovery_task

    assert sent_packets == ["AA:BB:CC:00:00:01", "AA:BB:CC:00:00:03"]
    assert "AA:BB:CC:00:00:02" not in sent_packets

    st_final = await orch.get_state()
    assert st_final.state == "NORMAL"
    assert st_final.snapshot_frozen is False

    nas_after = await db.fetch_one("SELECT wake_state FROM hosts WHERE name = 'nas'")
    ws_after = await db.fetch_one("SELECT wake_state FROM hosts WHERE name = 'workstation'")
    pve_after = await db.fetch_one("SELECT wake_state FROM hosts WHERE name = 'proxmox'")
    assert nas_after["wake_state"] == "WAKE_SUCCEEDED"
    assert ws_after["wake_state"] == "IDLE"
    assert pve_after["wake_state"] == "WAKE_SUCCEEDED"


@pytest.mark.asyncio
async def test_stability_hold_flicker_resets_to_on_battery(db, event_log) -> None:
    await db.execute(
        "UPDATE orchestrator_config SET min_battery_charge = 25.0, stability_hold_sec = 30 WHERE id = 1"
    )
    orch = RecoveryOrchestrator(db, NutTcpClient(), NotificationDispatcher(db, event_log), event_log)

    await orch.evaluate_telemetry(_snapshot("OB", charge=70.0))
    assert (await orch.get_state()).state == "ON_BATTERY"

    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=50.0))
    assert (await orch.get_state()).state == "STABILIZING"

    # Power flickers back to OB -> resets to ON_BATTERY
    await orch.evaluate_telemetry(_snapshot("OB", charge=49.0))
    st = await orch.get_state()
    assert st.state == "ON_BATTERY"
    assert st.stabilizing_started_at is None


@pytest.mark.asyncio
async def test_retry_loop_exhaustion_marks_wake_failed(db, event_log) -> None:
    host_id = await _insert_host(
        db,
        name="stubborn-node",
        ip="10.0.0.99",
        mac="11:22:33:44:55:66",
        boot_timeout=0,
        retry_interval=0,
        max_retries=3,
    )

    attempts: list[str] = []

    def fake_wol(mac: str, _bcast: str | None) -> list[str]:
        attempts.append(mac)
        return ["255.255.255.255:9"]

    async def always_down(_ip: str, _m: str, _p: int | None, _t: float) -> bool:
        return False

    orch = RecoveryOrchestrator(
        db,
        NutTcpClient(),
        NotificationDispatcher(db, event_log),
        event_log,
        reachability_fn=always_down,
        wol_sender=fake_wol,
        check_poll_step=0.01,
    )

    await orch.manual_wake_host(host_id, track_retries=True)
    await asyncio.sleep(0.05)
    if host_id in orch._manual_tasks:
        await orch._manual_tasks[host_id]

    assert len(attempts) == 3
    row = await db.fetch_one("SELECT wake_state, wake_attempt, last_wake_error FROM hosts WHERE id = ?", (host_id,))
    assert row["wake_state"] == "WAKE_FAILED"
    assert row["wake_attempt"] == 3
    assert "3 attempt(s)" in row["last_wake_error"]


@pytest.mark.asyncio
async def test_reboot_reconciliation_resumes_interrupted_recovery(db, event_log) -> None:
    host_id = await _insert_host(
        db,
        name="node-a",
        ip="10.0.0.15",
        mac="AA:11:22:33:44:55",
    )
    now = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()
    await db.execute(
        "UPDATE hosts SET wake_state = 'WAKING', wake_attempt = 2 WHERE id = ?",
        (host_id,),
    )
    await db.execute(
        "UPDATE orchestrator_state SET state = 'RECOVERING', snapshot_frozen = 1, is_dry_run = 0, recovery_started_at = ? WHERE id = 1",
        (now,),
    )

    orch = RecoveryOrchestrator(db, NutTcpClient(), NotificationDispatcher(db, event_log), event_log)
    await orch.reconcile_on_startup()

    st = await orch.get_state()
    assert st.state == "ON_BATTERY"
    assert st.snapshot_frozen is True
    host = await db.fetch_one("SELECT wake_state, wake_attempt FROM hosts WHERE id = ?", (host_id,))
    assert host["wake_state"] == "IDLE"
    assert host["wake_attempt"] == 0


@pytest.mark.asyncio
async def test_reboot_reconciliation_clears_dry_run_and_protects_boot_grace(db, event_log) -> None:
    host_id = await _insert_host(
        db,
        name="always-box",
        ip="10.0.0.16",
        mac="AA:11:22:33:44:66",
        was_online=1,
        always_wake=1,
        boot_timeout=1,
        max_retries=1,
    )
    now = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()
    await db.execute(
        "UPDATE orchestrator_state SET state = 'RECOVERING', snapshot_frozen = 1, is_dry_run = 1, recovery_started_at = ? WHERE id = 1",
        (now,),
    )
    await db.execute("UPDATE orchestrator_config SET cold_start_boot_grace_sec = 60, min_battery_charge = 25.0 WHERE id = 1")

    sent: list[str] = []
    online_ips: set[str] = set()

    def fake_wol(mac: str, _bcast: str | None) -> list[str]:
        sent.append(mac)
        online_ips.add("10.0.0.16")
        return ["255.255.255.255:9"]

    async def fake_reach(ip: str, _m: str, _p: int | None, _t: float) -> bool:
        return ip in online_ips

    orch = RecoveryOrchestrator(
        db,
        NutTcpClient(),
        NotificationDispatcher(db, event_log),
        event_log,
        reachability_fn=fake_reach,
        wol_sender=fake_wol,
        check_poll_step=0.01,
    )
    await orch.reconcile_on_startup()

    # Dry-run resets to NORMAL and unfrozen, while boot grace still shields HostMonitor
    st = await orch.get_state()
    assert st.state == "NORMAL"
    assert st.snapshot_frozen is False
    assert orch.is_cold_start_grace_active() is True

    monitor = HostMonitor(db, reachability_fn=fake_reach, boot_grace_check=orch.is_cold_start_grace_active)
    await monitor.poll_once()
    row = await db.fetch_one("SELECT is_online, was_online_before_outage FROM hosts WHERE id = ?", (host_id,))
    assert row["is_online"] == 0
    assert row["was_online_before_outage"] == 1

    # Once boot grace expires and UPS reports healthy OL, offline always_wake host wakes automatically
    orch._cold_start_boot_grace_sec = 0
    await orch.evaluate_telemetry(_snapshot("OL", charge=100.0))
    if orch._recovery_task is not None:
        await orch._recovery_task

    assert sent == ["AA:11:22:33:44:66"]
    row_after = await db.fetch_one("SELECT is_online, wake_state FROM hosts WHERE id = ?", (host_id,))
    assert row_after["is_online"] == 1
    assert row_after["wake_state"] == "WAKE_SUCCEEDED"


def test_parse_ip_addr_broadcasts_and_multi_target_wol(monkeypatch) -> None:
    sample_ip_output = (
        "1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever\n"
        "2: eth0    inet 192.168.68.42/24 brd 192.168.68.255 scope global dynamic eth0\n"
        "3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\n"
        "4: br-abc123    inet 172.18.0.1/16 brd 172.18.255.255 scope global br-abc123\n"
    )
    parsed = parse_ip_addr_broadcasts(sample_ip_output)
    assert parsed == [("192.168.68.42", "192.168.68.255")]

    sent_calls: list[tuple[str | None, str, int, int]] = []

    class _FakeSocket:
        def __init__(self, *_args, **_kwargs) -> None:
            self.bound: str | None = None

        def __enter__(self):
            return self

        def __exit__(self, *_args) -> None:
            return None

        def setsockopt(self, *_args) -> None:
            return None

        def bind(self, addr) -> None:
            self.bound = addr[0]

        def sendto(self, data: bytes, addr) -> int:
            sent_calls.append((self.bound, addr[0], addr[1], len(data)))
            return len(data)

    monkeypatch.setattr("app.wol.magic_packet.discover_lan_broadcasts", lambda: parsed)
    monkeypatch.setattr("app.wol.magic_packet.socket.socket", _FakeSocket)

    targets = send_wol_packet("aa:bb:cc:dd:ee:ff", subnet_broadcast="192.168.68.255")
    assert "255.255.255.255:9" in targets
    assert "255.255.255.255:7" in targets
    assert "192.168.68.255:9" in targets
    assert "192.168.68.255:7" in targets
    assert any(c[0] == "192.168.68.42" and c[1] == "192.168.68.255" and c[2] == 9 and c[3] == 102 for c in sent_calls)


@pytest.mark.asyncio
async def test_stabilizing_return_to_ob_alerts_and_empty_wake_warns(db, event_log) -> None:
    await db.execute(
        "UPDATE orchestrator_config SET min_battery_charge = 25.0, stability_hold_sec = 30 WHERE id = 1"
    )
    dispatched: list[tuple[str, str]] = []

    class _StubDispatcher(NotificationDispatcher):
        async def dispatch_event(self, event_type: str, title: str, body: str, metadata=None):
            dispatched.append((event_type, title))
            return []

    orch = RecoveryOrchestrator(db, NutTcpClient(), _StubDispatcher(db, event_log), event_log)

    await orch.evaluate_telemetry(_snapshot("OB", charge=70.0))
    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=50.0))
    assert (await orch.get_state()).state == "STABILIZING"

    # Returning to OB during stability hold must re-alert ups_on_battery
    await orch.evaluate_telemetry(_snapshot("OB", charge=49.0))
    assert (await orch.get_state()).state == "ON_BATTERY"
    assert [e[0] for e in dispatched] == ["ups_on_battery", "ups_power_restored", "ups_on_battery"]

    # Recovery with no eligible hosts logs a warning with host eligibility breakdown
    await _insert_host(
        db,
        name="offline-box",
        ip="10.0.0.44",
        mac="AA:11:22:33:44:77",
        was_online=0,
        always_wake=0,
    )
    await orch.run_recovery_sequence(dry_run=False)
    logs = await event_log.query(category="orchestrator", severity="warning")
    assert any(item.event_type == "wake_sequence_empty" for item in logs.items)


@pytest.mark.asyncio
async def test_test_runs_and_simulations_emit_explicit_test_notifications(db, event_log) -> None:
    host_id = await _insert_host(
        db,
        name="workstation",
        ip="10.0.0.55",
        mac="AA:11:22:33:44:88",
        was_online=1,
        always_wake=1,
        boot_timeout=1,
        max_retries=1,
    )
    dispatched: list[tuple[str, str, str]] = []

    class _RecordingDispatcher(NotificationDispatcher):
        async def dispatch_event(self, event_type: str, title: str, body: str, metadata=None):
            dispatched.append((event_type, title, body))
            return []

    online_ips: set[str] = set()

    def fake_wol(mac: str, _bcast: str | None) -> list[str]:
        online_ips.add("10.0.0.55")
        return ["255.255.255.255:9"]

    async def fake_reach(ip: str, _m: str, _p: int | None, _t: float) -> bool:
        return ip in online_ips

    orch = RecoveryOrchestrator(
        db,
        NutTcpClient(),
        _RecordingDispatcher(db, event_log),
        event_log,
        reachability_fn=fake_reach,
        wol_sender=fake_wol,
        check_poll_step=0.01,
    )

    # 1. Dry-run individual host test emits [TEST — DRY RUN]
    await orch.test_run_host(host_id, dry_run=True)
    assert any("[TEST" in title and "DRY RUN" in title for _, title, _ in dispatched)

    # 2. Live individual host test emits [TEST — LIVE] start + [TEST] completion
    dispatched.clear()
    await orch.test_run_host(host_id, dry_run=False)
    if host_id in orch._manual_tasks:
        await orch._manual_tasks[host_id]
    assert any("[TEST — LIVE]" in title for _, title, _ in dispatched)
    assert any(evt == "host_wake_succeeded" and title.startswith("[TEST]") for evt, title, _ in dispatched)

    # 3. Bulk dry-run recovery simulation emits start & completed test notifications
    dispatched.clear()
    await orch.simulate_recovery(dry_run=True, scope="bulk")
    if orch._recovery_task is not None:
        await orch._recovery_task
    assert len(dispatched) >= 2
    assert all("[TEST" in title for _, title, _ in dispatched)


@pytest.mark.asyncio
async def test_only_after_shutdown_recovery_trigger_mode(db, event_log) -> None:
    # Migration v15 defaults
    cfg_row = await db.fetch_one("SELECT recovery_trigger_mode FROM orchestrator_config WHERE id = 1")
    assert cfg_row is not None
    assert cfg_row["recovery_trigger_mode"] == "always_on_ob"

    host_id = await _insert_host(
        db,
        name="pve-node",
        ip="10.0.0.70",
        mac="AA:BB:CC:11:22:70",
        was_online=1,
        always_wake=0,
        boot_timeout=1,
        max_retries=1,
    )
    await db.execute(
        """
        UPDATE hosts
        SET shutdown_mode = 'nut_stream', shutdown_battery_pct = 50.0
        WHERE id = ?
        """,
        (host_id,),
    )
    await db.execute(
        """
        UPDATE orchestrator_config
        SET min_battery_charge = 25.0,
            stability_hold_sec = 0,
            recovery_trigger_mode = 'only_after_shutdown'
        WHERE id = 1
        """
    )

    sent_packets: list[str] = []
    online_ips: set[str] = set()

    def fake_wol(mac: str, _bcast: str | None) -> list[str]:
        sent_packets.append(mac)
        online_ips.add("10.0.0.70")
        return ["255.255.255.255:9"]

    async def fake_reach(ip: str, _m: str, _p: int | None, _t: float) -> bool:
        return ip in online_ips

    orch = RecoveryOrchestrator(
        db,
        NutTcpClient(),
        NotificationDispatcher(db, event_log),
        event_log,
        reachability_fn=fake_reach,
        wol_sender=fake_wol,
        check_poll_step=0.01,
    )

    # 1. Brief OB (75% battery, above 50% host threshold, no LB/FSD) -> OL skips WoL
    await orch.evaluate_telemetry(_snapshot("OB DISCHRG", charge=75.0))
    st_ob = await orch.get_state()
    assert st_ob.state == "ON_BATTERY"
    assert st_ob.shutdown_triggered_during_outage is False

    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=76.0))
    st_ol = await orch.get_state()
    assert st_ol.state == "NORMAL"
    assert sent_packets == []
    skip_logs = await event_log.query(category="orchestrator")
    assert any(item.event_type == "recovery_skipped_no_shutdown" for item in skip_logs.items)

    # 2. OB reaching Low Battery (LB) triggers recovery on OL
    await orch.evaluate_telemetry(_snapshot("OB LB", charge=18.0))
    assert (await orch.get_state()).shutdown_triggered_during_outage is True
    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=30.0))
    if orch._recovery_task is not None:
        await orch._recovery_task
    assert sent_packets == ["AA:BB:CC:11:22:70"]
    assert (await orch.get_state()).shutdown_triggered_during_outage is False

    # 3. Host threshold shutdown triggered during OB (no UPS LB) also allows recovery on OL
    sent_packets.clear()
    online_ips.clear()
    await orch.evaluate_telemetry(_snapshot("OB DISCHRG", charge=45.0))
    assert (await orch.get_state()).shutdown_triggered_during_outage is True
    await orch.evaluate_telemetry(_snapshot("OL CHRG", charge=60.0))
    if orch._recovery_task is not None:
        await orch._recovery_task
    assert sent_packets == ["AA:BB:CC:11:22:70"]

    # 4. Cold-start reboot while ON_BATTERY marks shutdown_triggered_during_outage=1 so OL resumes
    await db.execute(
        "UPDATE orchestrator_state SET state = 'ON_BATTERY', shutdown_triggered_during_outage = 0 WHERE id = 1"
    )
    await orch.reconcile_on_startup()
    assert (await orch.get_state()).shutdown_triggered_during_outage is True
