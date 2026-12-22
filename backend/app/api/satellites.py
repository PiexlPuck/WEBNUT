"""ESP32-S3 Secure Telemetry Satellite discovery and pairing endpoints."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from app.config import settings
from app.models.schemas import (
    SatelliteDiscoverResponse,
    SatellitePairRequest,
    SatellitePairResponse,
)
from app.services.version_checker import read_local_version

router = APIRouter(prefix="/api/satellites", tags=["satellites"])


def _require_hub(request: Request):
    hub = getattr(request.app.state, "repeater_hub", None)
    if hub is None:
        raise HTTPException(
            status_code=400,
            detail="Satellite endpoints are only available on Main WebNUT instances",
        )
    return hub


@router.get("/discover", response_model=SatelliteDiscoverResponse)
async def discover_webnut_for_satellite(request: Request) -> SatelliteDiscoverResponse:
    """Auth-exempt lightweight probe used by unpaired ESP32-S3 satellites on LAN."""
    db = getattr(request.app.state, "db", None)
    instance_name = "WebNUT"
    if db is not None:
        row = await db.fetch_one("SELECT instance_name FROM onboarding_state WHERE id = 1")
        if row and str(row.get("instance_name") or "").strip():
            instance_name = str(row["instance_name"]).strip()
    return SatelliteDiscoverResponse(
        service="webnut",
        instance_name=instance_name,
        version=read_local_version(settings.webnut_version_file),
        web_port=settings.web_port,
        satellite_protocol=1,
        pair_path="/api/satellites/pair",
        ws_path="/ws/satellite",
    )


@router.post("/pair", response_model=SatellitePairResponse)
async def pair_esp32_satellite(
    payload: SatellitePairRequest,
    request: Request,
) -> SatellitePairResponse:
    """Pair an ESP32-S3 satellite using ephemeral P-256 ECDH + HMAC join-token proof."""
    hub = _require_hub(request)
    remote_ip = request.client.host if request.client else ""
    try:
        return await hub.pair_esp32_satellite(payload, remote_ip=remote_ip)
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
