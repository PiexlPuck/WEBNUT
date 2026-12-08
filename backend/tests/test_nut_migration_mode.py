"""Tests for WEBNUT_NUT_ACTIVE=false staged native NUT migration mode."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.nut import router as nut_router
from app.api.orchestrator import router as orchestrator_router
from app.api.system import router as system_router
from app.models.schemas import OrchestratorConfigModel
from app.notifications.dispatcher import NotificationDispatcher
from app.nut.manager import NutConfigManager
from app.nut.supervisor import NutSupervisor
from app.services.ws_hub import WebSocketHub
from app.wol.orchestrator import RecoveryOrchestrator


@pytest.mark.asyncio
async def test_nut_manager_saves_without_reload_when_inactive(tmp_path: Path, event_log):
    supervisor = AsyncMock(spec=NutSupervisor)
    manager = NutConfigManager(tmp_path, supervisor, event_log, nut_active=False)

    raw, applied, msg = await manager.save_config(
        "ups.conf",
        {
            "global_directives": [{"key": "maxretry", "value": "3"}],
            "ups_list": [
                {
                    "name": "eaton",
                    "driver": "usbhid-ups",
                    "port": "auto",
                    "desc": "Rack UPS",
                    "directives": [],
                }
            ],
        },
        apply_reload=True,
    )

    assert applied is False
    assert "NUT inactive" in msg
    assert "[eaton]" in raw
    assert (tmp_path / "ups.conf").exists()
    supervisor.stop_service.assert_not_called()
    supervisor.restart_service.assert_not_called()
    supervisor.sync_services.assert_not_called()


@pytest.mark.asyncio
async def test_supervisor_reports_inactive_migration_status(tmp_path: Path):
    supervisor = NutSupervisor(nut_dir=tmp_path)
    statuses = await supervisor.get_services_status(external_mode=False, nut_active=False)

    assert [s.name for s in statuses] == ["upsd", "upsmon", "drivers"]
    for s in statuses:
        assert s.status == "stopped"
        assert "migration mode" in s.detail.lower()


@pytest.mark.asyncio
async def test_orchestrator_poll_once_skips_nut_when_inactive(db, event_log):
    nut_client = AsyncMock()
    dispatcher = NotificationDispatcher(db, event_log)
    ws_hub = WebSocketHub()
    orch = RecoveryOrchestrator(
        db=db,
        nut_client=nut_client,
        dispatcher=dispatcher,
        event_log=event_log,
        ws_hub=ws_hub,
        nut_active=False,
    )

    snap = await orch.poll_once()

    assert snap["connected"] is False
    assert "migration mode" in (snap["error"] or "").lower()
    assert snap["ups_list"] == []
    nut_client.fetch_telemetry.assert_not_called()


@pytest.mark.asyncio
async def test_api_endpoints_respect_nut_inactive_mode(tmp_path: Path, db, event_log):
    app = FastAPI()
    app.include_router(system_router)
    app.include_router(nut_router)
    app.include_router(orchestrator_router)

    supervisor = NutSupervisor(nut_dir=tmp_path)
    nut_manager = NutConfigManager(tmp_path, supervisor, event_log, nut_active=False)
    ws_hub = WebSocketHub()
    repeater = SimpleNamespace(
        running=False,
        port=3493,
        start=AsyncMock(),
        stop=AsyncMock(),
    )
    orch = RecoveryOrchestrator(
        db=db,
        nut_client=AsyncMock(),
        dispatcher=NotificationDispatcher(db, event_log),
        event_log=event_log,
        ws_hub=ws_hub,
        repeater=repeater,  # type: ignore[arg-type]
        nut_active=False,
    )

    app.state.role = "main"
    app.state.nut_active = False
    app.state.db = db
    app.state.event_log = event_log
    app.state.supervisor = supervisor
    app.state.nut_manager = nut_manager
    app.state.ws_hub = ws_hub
    app.state.repeater = repeater
    app.state.orchestrator = orch

    client = TestClient(app)

    info_res = client.get("/api/system/info")
    assert info_res.status_code == 200
    assert info_res.json()["nut_active"] is False

    svc_res = client.get("/api/nut/services")
    assert svc_res.status_code == 200
    assert all(s["status"] == "stopped" and "migration mode" in s["detail"].lower() for s in svc_res.json())

    restart_res = client.post("/api/nut/services/upsd/restart")
    assert restart_res.status_code == 409
    assert "migration mode" in restart_res.json()["detail"].lower()

    # Updating orchestrator config with repeater_enabled=True must NOT start repeater while NUT is inactive
    cfg_payload = OrchestratorConfigModel(repeater_enabled=True, repeater_port=3495).model_dump()
    cfg_res = client.put("/api/orchestrator/config", json=cfg_payload)
    assert cfg_res.status_code == 200
    assert cfg_res.json()["repeater_port"] == 3495
    repeater.start.assert_not_called()
