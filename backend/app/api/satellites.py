"""ESP32-S3 Secure Telemetry Satellite discovery, pairing, and firmware package endpoints."""

from __future__ import annotations

import io
from pathlib import Path
import zipfile

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response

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


def _resolve_firmware_dir() -> Path | None:
    candidates = [
        Path("/app/firmware/esp32-s3-satellite"),
        Path(__file__).resolve().parents[3] / "firmware" / "esp32-s3-satellite",
    ]
    for cand in candidates:
        if (cand / "platformio.ini").is_file():
            return cand
    return None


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


@router.get("/firmware/info")
async def get_satellite_firmware_info() -> dict:
    """Metadata and hosted URLs for flashing ESP32-S3 satellite firmware."""
    fw_dir = _resolve_firmware_dir()
    repo = settings.webnut_github_repo.strip("/")
    owner, _, repo_name = repo.partition("/")
    pages_url = (
        f"https://{owner.lower()}.github.io/{repo_name}/"
        if owner and repo_name
        else "https://piexlpuck.github.io/WEBNUT/"
    )
    release_base = f"https://github.com/{repo}/releases/latest/download"
    return {
        "firmware_version": "1.1.0",
        "webnut_version": read_local_version(settings.webnut_version_file),
        "source_available": fw_dir is not None,
        "source_zip_path": "/api/satellites/firmware/source.zip",
        "hosted_web_flasher_url": pages_url,
        "factory_bin_url": f"{pages_url}webnut-esp32s3-factory.bin",
        "sim_factory_bin_url": f"{pages_url}webnut-esp32s3-sim-factory.bin",
        "release_download_base": release_base,
    }


@router.get("/firmware/source.zip")
async def download_satellite_firmware_source() -> Response:
    """Download a clean PlatformIO project ZIP for the ESP32-S3 satellite directly from WebNUT."""
    fw_dir = _resolve_firmware_dir()
    if fw_dir is None:
        raise HTTPException(status_code=404, detail="ESP32-S3 satellite firmware directory not found")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(fw_dir.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(fw_dir)
            if any(part.startswith(".pio") or part == "__pycache__" for part in rel.parts):
                continue
            arcname = Path("esp32-s3-satellite") / rel
            zf.write(path, arcname.as_posix())

    return Response(
        content=buf.getvalue(),
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="webnut-esp32-s3-satellite-firmware.zip"'
        },
    )
