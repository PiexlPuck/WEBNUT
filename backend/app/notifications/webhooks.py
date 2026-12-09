"""Webhook, Discord, Slack, and ntfy notification providers."""

from __future__ import annotations

import ipaddress
import re
from typing import Any
from urllib.parse import urlparse

import httpx

from app.database import utc_now_iso
from app.notifications.base import DeliveryResult, NotificationMessage, NotificationProvider

_PRIORITY_TO_COLOR = {
    -2: 0x64748B,  # slate
    -1: 0x38BDF8,  # sky
    0: 0x6366F1,   # indigo
    1: 0xF59E0B,   # amber
    2: 0xEF4444,   # rose
}

_PRIORITY_TO_NTFY = {
    -2: 1,
    -1: 2,
    0: 3,
    1: 4,
    2: 5,
}

_NTFY_TOPIC_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_BLOCKED_HOSTNAMES = {
    "localhost",
    "localhost.localdomain",
    "metadata",
    "metadata.google.internal",
}


def validate_ntfy_topic(raw_topic: str) -> str:
    """Validate an ntfy topic name against path traversal and header/query injection."""
    cleaned = (raw_topic or "").strip().strip("/")
    if not cleaned:
        return ""
    if not _NTFY_TOPIC_RE.fullmatch(cleaned):
        raise ValueError(
            "ntfy topic must be 1-64 characters using only letters, digits, '_', '.', or '-'"
        )
    return cleaned


def validate_webhook_url(provider_type: str, raw_url: str) -> str:
    """Validate notification webhook URLs against SSRF loopback/metadata targets and provider domains."""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        return ""
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in cleaned):
        raise ValueError("Webhook URL cannot contain whitespace or control characters")

    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Webhook URL must be a valid http:// or https:// URL")

    host = parsed.hostname.strip().lower()
    if host in _BLOCKED_HOSTNAMES or host.endswith(".localhost"):
        raise ValueError("Webhook URL cannot target localhost or cloud metadata endpoints")

    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None

    if ip is not None and (
        ip.is_loopback or ip.is_unspecified or ip.is_link_local or ip.is_multicast
    ):
        raise ValueError(
            "Webhook URL cannot target loopback, unspecified, multicast, or link-local metadata IPs"
        )

    if provider_type == "discord":
        if scheme != "https" or not (
            host in ("discord.com", "discordapp.com")
            or host.endswith(".discord.com")
            or host.endswith(".discordapp.com")
        ):
            raise ValueError("Discord webhook URL must use https://discord.com or https://discordapp.com")
    elif provider_type == "slack":
        if scheme != "https" or host not in ("hooks.slack.com", "hooks.slack-gov.com"):
            raise ValueError("Slack webhook URL must use https://hooks.slack.com")

    return cleaned


class _HttpNotificationProvider(NotificationProvider):
    """Shared HTTP delivery + secret sanitization for URL-based providers."""

    def __init__(
        self,
        url: str,
        token: str = "",
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.url = url.strip()
        self.token = token.strip()
        self._external_client = http_client

    def _sanitize(self, text: str) -> str:
        cleaned = text
        for secret in (self.url, self.token):
            if secret:
                cleaned = cleaned.replace(secret, "[REDACTED]")
        return cleaned

    async def _post_request(
        self,
        target_url: str,
        *,
        json_body: dict[str, Any] | None = None,
        content: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> DeliveryResult:
        try:
            validate_webhook_url(self.provider_type, target_url)
            kwargs: dict[str, Any] = {"headers": headers or {}, "timeout": 10.0}
            if json_body is not None:
                kwargs["json"] = json_body
            elif content is not None:
                kwargs["content"] = content

            if self._external_client is not None:
                resp = await self._external_client.post(target_url, **kwargs)
            else:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    resp = await client.post(target_url, **kwargs)

            if 200 <= resp.status_code < 300:
                return DeliveryResult(
                    provider=self.provider_type,
                    success=True,
                    status_code=resp.status_code,
                    response_body="",
                )
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                status_code=resp.status_code,
                error=f"{self.provider_type} HTTP {resp.status_code}",
                response_body="",
            )
        except Exception as exc:
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                error=self._sanitize(str(exc)),
            )


class DiscordWebhookProvider(_HttpNotificationProvider):
    provider_type = "discord"

    async def send(self, message: NotificationMessage) -> DeliveryResult:
        if not self.url:
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                error="Discord webhook URL must be configured",
            )
        color = _PRIORITY_TO_COLOR.get(int(message.priority), 0x6366F1)
        payload = {
            "username": "WebNUT",
            "embeds": [
                {
                    "title": message.title[:256],
                    "description": message.body[:4000],
                    "color": color,
                    "footer": {"text": f"event: {message.event_type}"},
                    "timestamp": utc_now_iso(),
                }
            ],
        }
        return await self._post_request(self.url, json_body=payload)


class SlackWebhookProvider(_HttpNotificationProvider):
    provider_type = "slack"

    async def send(self, message: NotificationMessage) -> DeliveryResult:
        if not self.url:
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                error="Slack webhook URL must be configured",
            )
        payload = {
            "text": f"*{message.title}*\n{message.body}",
        }
        return await self._post_request(self.url, json_body=payload)


class NtfyProvider(_HttpNotificationProvider):
    provider_type = "ntfy"

    def __init__(
        self,
        url: str,
        topic: str = "",
        token: str = "",
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__(url=url or "https://ntfy.sh", token=token, http_client=http_client)
        self.topic = topic.strip().strip("/")

    async def send(self, message: NotificationMessage) -> DeliveryResult:
        if not self.topic:
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                error="ntfy topic must be configured",
            )
        try:
            safe_topic = validate_ntfy_topic(self.topic)
        except ValueError as exc:
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                error=str(exc),
            )
        target_url = self.url.rstrip("/") or "https://ntfy.sh"
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        payload: dict[str, Any] = {
            "topic": safe_topic,
            "title": message.title[:256],
            "message": message.body,
            "priority": int(_PRIORITY_TO_NTFY.get(int(message.priority), 3)),
            "tags": ["zap" if "restored" in message.event_type else "warning"],
        }
        return await self._post_request(
            target_url,
            json_body=payload,
            headers=headers,
        )


class GenericWebhookProvider(_HttpNotificationProvider):
    provider_type = "webhook"

    async def send(self, message: NotificationMessage) -> DeliveryResult:
        if not self.url:
            return DeliveryResult(
                provider=self.provider_type,
                success=False,
                error="Webhook URL must be configured",
            )
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        payload = {
            "source": "webnut",
            "event_type": message.event_type,
            "title": message.title,
            "body": message.body,
            "priority": int(message.priority),
            "metadata": message.metadata,
            "timestamp": utc_now_iso(),
        }
        return await self._post_request(self.url, json_body=payload, headers=headers)
