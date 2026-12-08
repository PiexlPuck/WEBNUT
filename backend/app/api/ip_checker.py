"""Manual-only Active IP Checker API endpoints (Migration Mode only)."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request

from app.models.schemas import (
    DiscoveredIpEntry,
    IpCheckerScanRequest,
    IpCheckerScanResponse,
    IpCheckerStatusResponse,
)
from app.services.ip_checker import detect_local_subnets

router = APIRouter(prefix="/api/ip-checker", tags=["ip-checker"])


def _check_allowed(request: Request) -> None:
    nut_active = bool(getattr(request.app.state, "nut_active", True))
    enabled = bool(getattr(request.app.state, "ip_checker_enabled", False))
    if nut_active:
        raise HTTPException(
            status_code=403,
            detail="Active IP Checker is only allowed during NUT Migration Mode (WEBNUT_NUT_ACTIVE=false).",
        )
    if not enabled:
        raise HTTPException(
            status_code=403,
            detail="Active IP Checker is disabled. Enable WEBNUT_IP_CHECKER_ENABLED=true during migration.",
        )


@router.get("/status", response_model=IpCheckerStatusResponse)
async def get_ip_checker_status(request: Request) -> IpCheckerStatusResponse:
    checker = request.app.state.ip_checker
    nut_active = bool(getattr(request.app.state, "nut_active", True))
    enabled = bool(getattr(request.app.state, "ip_checker_enabled", False))
    migration_mode = not nut_active
    subnets = await detect_local_subnets()
    count = await checker.count_entries()
    return IpCheckerStatusResponse(
        enabled=enabled,
        migration_mode=migration_mode,
        allowed=enabled and migration_mode,
        scanning=bool(checker.scanning),
        detected_subnets=subnets,
        last_scan_at=checker.last_scan_at,
        last_scan_subnet=checker.last_scan_subnet,
        count=count,
    )


@router.get("/entries", response_model=list[DiscoveredIpEntry])
async def list_ip_checker_entries(request: Request) -> list[DiscoveredIpEntry]:
    return await request.app.state.ip_checker.list_entries()


@router.post("/scan", response_model=IpCheckerScanResponse)
async def run_ip_checker_scan(
    payload: IpCheckerScanRequest,
    request: Request,
) -> IpCheckerScanResponse:
    _check_allowed(request)
    checker = request.app.state.ip_checker
    try:
        return await checker.scan_subnet(payload.subnet)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.delete("/entries/{entry_id}")
async def delete_ip_checker_entry(entry_id: int, request: Request) -> dict:
    deleted = await request.app.state.ip_checker.delete_entry(entry_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Discovered IP entry not found")
    return {"deleted": True, "id": entry_id}


@router.delete("/entries")
async def clear_ip_checker_entries(request: Request) -> dict:
    deleted_count = await request.app.state.ip_checker.clear_entries()
    return {"deleted": deleted_count}
