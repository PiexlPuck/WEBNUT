"""Optional Web UI login, session verification, rate limiting, and security configuration endpoints."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Request, Response

from app.models.schemas import (
    AuthConfigUpdateRequest,
    AuthLoginRequest,
    AuthStatusResponse,
)
from app.services.auth import SESSION_COOKIE_NAME, SESSION_TTL_SEC

router = APIRouter(prefix="/api/auth", tags=["auth"])


def _is_https_request(request: Request) -> bool:
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
    if forwarded_proto == "https":
        return True
    return request.url.scheme.lower() == "https"


def _client_ip(request: Request) -> str:
    return request.client.host if request.client and request.client.host else "unknown"


@router.get("/status", response_model=AuthStatusResponse)
async def get_auth_status(request: Request) -> AuthStatusResponse:
    auth = request.app.state.auth_service
    row = await auth.get_config_row()
    enabled = bool(row.get("enabled")) and bool(row.get("password_hash"))
    username = str(row.get("username") or "admin")
    password_configured = bool(row.get("password_hash"))
    if not enabled:
        return AuthStatusResponse(
            enabled=False,
            authenticated=True,
            username=username,
            password_configured=password_configured,
        )
    token = request.cookies.get(SESSION_COOKIE_NAME)
    authed_user = await auth.verify_session_token(token)
    return AuthStatusResponse(
        enabled=True,
        authenticated=bool(authed_user),
        username=username,
        password_configured=password_configured,
    )


@router.post("/login", response_model=AuthStatusResponse)
async def login(
    payload: AuthLoginRequest,
    request: Request,
    response: Response,
) -> AuthStatusResponse:
    auth = request.app.state.auth_service
    event_log = getattr(request.app.state, "event_log", None)
    remote_ip = _client_ip(request)

    limited, retry_after = auth.rate_limiter.is_limited(remote_ip)
    if limited:
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed login attempts. Try again in {retry_after}s.",
            headers={"Retry-After": str(retry_after)},
        )

    ok = await auth.verify_credentials(payload.username, payload.password)
    if not ok:
        auth.rate_limiter.record_failure(remote_ip)
        if event_log is not None:
            await event_log.record(
                "system",
                "warning",
                "auth_login_failed",
                f"Failed Web UI login attempt for '{payload.username.strip()}' from {remote_ip}",
                {"username": payload.username.strip(), "remote_ip": remote_ip},
            )
        raise HTTPException(status_code=401, detail="Invalid username or password")

    auth.rate_limiter.clear(remote_ip)
    token = await auth.create_session_token(payload.username.strip())
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="strict",
        secure=_is_https_request(request),
        max_age=SESSION_TTL_SEC,
        path="/",
    )
    row = await auth.get_config_row()
    if event_log is not None:
        await event_log.record(
            "system",
            "info",
            "auth_login_succeeded",
            f"Web UI login succeeded for '{row.get('username') or 'admin'}' from {remote_ip}",
            {"username": str(row.get("username") or "admin"), "remote_ip": remote_ip},
        )
    return AuthStatusResponse(
        enabled=bool(row.get("enabled")),
        authenticated=True,
        username=str(row.get("username") or "admin"),
        password_configured=bool(row.get("password_hash")),
    )


@router.post("/logout", response_model=AuthStatusResponse)
async def logout(request: Request, response: Response) -> AuthStatusResponse:
    auth = request.app.state.auth_service
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if token and await auth.verify_session_token(token) is not None:
        await auth.rotate_session_secret()
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")
    row = await auth.get_config_row()
    enabled = bool(row.get("enabled")) and bool(row.get("password_hash"))
    return AuthStatusResponse(
        enabled=enabled,
        authenticated=not enabled,
        username=str(row.get("username") or "admin"),
        password_configured=bool(row.get("password_hash")),
    )


@router.put("/config", response_model=AuthStatusResponse)
async def update_auth_config(
    payload: AuthConfigUpdateRequest,
    request: Request,
    response: Response,
) -> AuthStatusResponse:
    auth = request.app.state.auth_service
    event_log = getattr(request.app.state, "event_log", None)
    try:
        row = await auth.update_config(
            enabled=payload.enabled,
            username=payload.username,
            password=payload.password,
            current_password=payload.current_password,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    enabled = bool(row.get("enabled")) and bool(row.get("password_hash"))
    username = str(row.get("username") or "admin")
    if enabled:
        from app.api.integrations import ensure_integration_api_key_when_auth_enabled

        await ensure_integration_api_key_when_auth_enabled(
            getattr(request.app.state, "db", None),
            getattr(request.app.state, "secret_box", None),
        )
        # Refresh session cookie so enabling/rotating auth doesn't lock out the current admin session
        token = await auth.create_session_token(username)
        response.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=token,
            httponly=True,
            samesite="strict",
            secure=_is_https_request(request),
            max_age=SESSION_TTL_SEC,
            path="/",
        )
    else:
        response.delete_cookie(key=SESSION_COOKIE_NAME, path="/")

    if event_log is not None:
        await event_log.record(
            "system",
            "info" if enabled else "warning",
            "auth_config_updated",
            f"Web UI authentication {'enabled/updated' if enabled else 'disabled'} (user='{username}')",
            {"enabled": enabled, "username": username},
        )

    return AuthStatusResponse(
        enabled=enabled,
        authenticated=True,
        username=username,
        password_configured=bool(row.get("password_hash")),
    )
