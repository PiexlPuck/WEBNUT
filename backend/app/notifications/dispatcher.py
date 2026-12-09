"""Notification dispatcher managing event rules, provider configs, and audit logs."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

import httpx

from app.database import Database, utc_now_iso
from app.models.schemas import (
    SECRET_MASK,
    NotificationRuleItem,
    NotificationSettingsResponse,
    PushoverConfigRequest,
    PushoverConfigView,
    WebhookProviderConfigRequest,
    WebhookProviderConfigView,
)
from app.notifications.base import DeliveryResult, NotificationMessage, NotificationProvider
from app.notifications.pushover import PushoverProvider
from app.notifications.webhooks import (
    DiscordWebhookProvider,
    GenericWebhookProvider,
    NtfyProvider,
    SlackWebhookProvider,
    validate_ntfy_topic,
    validate_webhook_url,
)
from app.services.crypto import SecretBox
from app.services.event_log import EventLogService

logger = logging.getLogger(__name__)


class NotificationDispatcher:
    """Routes system events to configured NotificationProvider instances."""

    def __init__(
        self,
        db: Database,
        event_log: EventLogService,
        http_client: httpx.AsyncClient | None = None,
        secret_box: SecretBox | None = None,
    ) -> None:
        self.db = db
        self.event_log = event_log
        self.http_client = http_client
        self.secret_box = secret_box

    def _encode_config_json(self, cfg: dict[str, Any]) -> str:
        raw_json = json.dumps(cfg)
        if self.secret_box is not None:
            return self.secret_box.encrypt_prefixed(raw_json)
        return raw_json

    def _decode_config_json(self, raw_stored: str | None) -> dict[str, Any]:
        text = str(raw_stored or "")
        if not text:
            return {}
        if self.secret_box is not None:
            text = self.secret_box.decrypt_or_plain(text)
        try:
            parsed = json.loads(text or "{}")
            return parsed if isinstance(parsed, dict) else {}
        except json.JSONDecodeError:
            return {}

    async def _get_provider_row(self, provider_type: str) -> tuple[bool, dict[str, Any]]:
        row = await self.db.fetch_one(
            "SELECT enabled, config_json FROM notification_providers WHERE provider_type = ?",
            (provider_type,),
        )
        if row is None:
            return False, {}
        cfg = self._decode_config_json(row.get("config_json"))
        return bool(row["enabled"]), cfg

    async def _get_pushover_row(self) -> tuple[bool, dict[str, Any]]:
        return await self._get_provider_row("pushover")

    async def _get_webhook_view(self, provider_type: str) -> WebhookProviderConfigView:
        enabled, cfg = await self._get_provider_row(provider_type)
        url = str(cfg.get("url", ""))
        token = str(cfg.get("token", ""))
        topic = str(cfg.get("topic", ""))
        mask_url = bool(
            url and (provider_type in ("discord", "slack", "webhook") or "@" in url)
        )
        return WebhookProviderConfigView(
            provider_type=provider_type,  # type: ignore[arg-type]
            enabled=enabled,
            url_configured=bool(url),
            token_configured=bool(token),
            url=SECRET_MASK if mask_url else url,
            token=SECRET_MASK if token else "",
            topic=topic,
        )

    async def get_settings(self) -> NotificationSettingsResponse:
        enabled, cfg = await self._get_pushover_row()
        user_key = str(cfg.get("user_key", ""))
        api_token = str(cfg.get("api_token", ""))
        view = PushoverConfigView(
            enabled=enabled,
            user_key_configured=bool(user_key),
            api_token_configured=bool(api_token),
            user_key=SECRET_MASK if user_key else "",
            api_token=SECRET_MASK if api_token else "",
            device=str(cfg.get("device", "")),
            sound=str(cfg.get("sound", "")),
            emergency_retry_sec=int(cfg.get("emergency_retry_sec", 60)),
            emergency_expire_sec=int(cfg.get("emergency_expire_sec", 3600)),
        )
        discord_view = await self._get_webhook_view("discord")
        slack_view = await self._get_webhook_view("slack")
        ntfy_view = await self._get_webhook_view("ntfy")
        webhook_view = await self._get_webhook_view("webhook")
        rules_rows = await self.db.fetch_all(
            "SELECT event_type, enabled, priority FROM notification_rules ORDER BY event_type ASC"
        )
        rules = [
            NotificationRuleItem(
                event_type=r["event_type"],
                enabled=bool(r["enabled"]),
                priority=int(r["priority"]),
            )
            for r in rules_rows
        ]
        return NotificationSettingsResponse(
            pushover=view,
            discord=discord_view,
            slack=slack_view,
            ntfy=ntfy_view,
            webhook=webhook_view,
            rules=rules,
        )

    async def update_webhook_provider_config(
        self,
        provider_type: str,
        req: WebhookProviderConfigRequest,
    ) -> WebhookProviderConfigView:
        if provider_type not in ("discord", "slack", "ntfy", "webhook"):
            raise ValueError(f"Unsupported webhook provider '{provider_type}'")
        _, existing_cfg = await self._get_provider_row(provider_type)
        url = (
            existing_cfg.get("url", "")
            if req.url == SECRET_MASK
            else req.url.strip()
        )
        token = (
            existing_cfg.get("token", "")
            if req.token == SECRET_MASK
            else req.token.strip()
        )
        topic = req.topic.strip()
        if url:
            url = validate_webhook_url(provider_type, url)
        elif req.enabled and provider_type in ("discord", "slack", "webhook"):
            raise ValueError(f"{provider_type.capitalize()} webhook URL is required when enabled")
        if provider_type == "ntfy":
            if topic:
                topic = validate_ntfy_topic(topic)
            elif req.enabled:
                raise ValueError("ntfy topic is required when enabled")
        new_cfg = {
            "url": url,
            "token": token,
            "topic": topic,
        }
        now = utc_now_iso()
        await self.db.execute(
            """
            INSERT INTO notification_providers (provider_type, enabled, config_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(provider_type) DO UPDATE SET
                enabled = excluded.enabled,
                config_json = excluded.config_json,
                updated_at = excluded.updated_at
            """,
            (provider_type, 1 if req.enabled else 0, self._encode_config_json(new_cfg), now),
        )
        await self.event_log.record(
            "notification",
            "info",
            "notification_config_updated",
            f"Updated {provider_type} settings (enabled={req.enabled})",
        )
        return await self._get_webhook_view(provider_type)

    async def update_pushover_config(self, req: PushoverConfigRequest) -> PushoverConfigView:
        _, existing_cfg = await self._get_pushover_row()
        user_key = (
            existing_cfg.get("user_key", "")
            if req.user_key == SECRET_MASK
            else req.user_key.strip()
        )
        api_token = (
            existing_cfg.get("api_token", "")
            if req.api_token == SECRET_MASK
            else req.api_token.strip()
        )
        new_cfg = {
            "user_key": user_key,
            "api_token": api_token,
            "device": req.device.strip(),
            "sound": req.sound.strip(),
            "emergency_retry_sec": req.emergency_retry_sec,
            "emergency_expire_sec": req.emergency_expire_sec,
        }
        now = utc_now_iso()
        await self.db.execute(
            """
            INSERT INTO notification_providers (provider_type, enabled, config_json, updated_at)
            VALUES ('pushover', ?, ?, ?)
            ON CONFLICT(provider_type) DO UPDATE SET
                enabled = excluded.enabled,
                config_json = excluded.config_json,
                updated_at = excluded.updated_at
            """,
            (1 if req.enabled else 0, self._encode_config_json(new_cfg), now),
        )
        await self.event_log.record(
            "notification",
            "info",
            "notification_config_updated",
            f"Updated Pushover settings (enabled={req.enabled})",
        )
        settings = await self.get_settings()
        return settings.pushover

    async def update_rules(self, rules: list[NotificationRuleItem]) -> list[NotificationRuleItem]:
        now = utc_now_iso()
        for rule in rules:
            await self.db.execute(
                """
                INSERT INTO notification_rules (event_type, enabled, priority, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(event_type) DO UPDATE SET
                    enabled = excluded.enabled,
                    priority = excluded.priority,
                    updated_at = excluded.updated_at
                """,
                (rule.event_type, 1 if rule.enabled else 0, rule.priority, now),
            )
        await self.event_log.record(
            "notification",
            "info",
            "notification_rules_updated",
            f"Updated {len(rules)} notification event rules",
        )
        settings = await self.get_settings()
        return settings.rules

    def _instantiate_provider(self, provider_type: str, cfg: dict[str, Any]) -> NotificationProvider | None:
        if provider_type == "pushover":
            return PushoverProvider(
                user_key=str(cfg.get("user_key", "")),
                api_token=str(cfg.get("api_token", "")),
                device=str(cfg.get("device", "")),
                sound=str(cfg.get("sound", "")),
                emergency_retry_sec=int(cfg.get("emergency_retry_sec", 60)),
                emergency_expire_sec=int(cfg.get("emergency_expire_sec", 3600)),
                http_client=self.http_client,
            )
        if provider_type == "discord":
            return DiscordWebhookProvider(url=str(cfg.get("url", "")), http_client=self.http_client)
        if provider_type == "slack":
            return SlackWebhookProvider(url=str(cfg.get("url", "")), http_client=self.http_client)
        if provider_type == "ntfy":
            return NtfyProvider(
                url=str(cfg.get("url", "")),
                topic=str(cfg.get("topic", "")),
                token=str(cfg.get("token", "")),
                http_client=self.http_client,
            )
        if provider_type == "webhook":
            return GenericWebhookProvider(
                url=str(cfg.get("url", "")),
                token=str(cfg.get("token", "")),
                http_client=self.http_client,
            )
        return None

    async def _build_enabled_providers(self) -> list[NotificationProvider]:
        providers: list[NotificationProvider] = []
        for ptype in ("pushover", "discord", "slack", "ntfy", "webhook"):
            enabled, cfg = await self._get_provider_row(ptype)
            if enabled:
                inst = self._instantiate_provider(ptype, cfg)
                if inst is not None:
                    providers.append(inst)
        return providers

    async def _get_instance_name(self) -> str:
        try:
            ob_row = await self.db.fetch_one(
                "SELECT instance_name FROM onboarding_state WHERE id = 1"
            )
            if ob_row:
                inst_name = str(ob_row.get("instance_name") or "").strip()
                if inst_name:
                    return inst_name
        except Exception:
            pass
        return "WebNUT"

    @staticmethod
    def _format_title(title: str, instance_name: str) -> str:
        if (
            instance_name
            and instance_name.lower() != "webnut"
            and instance_name.lower() not in title.lower()
        ):
            return f"[{instance_name}] {title}"
        return title

    async def dispatch_event(
        self,
        event_type: str,
        title: str,
        body: str,
        metadata: dict[str, Any] | None = None,
    ) -> list[DeliveryResult]:
        rule = await self.db.fetch_one(
            "SELECT enabled, priority FROM notification_rules WHERE event_type = ?",
            (event_type,),
        )
        if rule is not None and not bool(rule["enabled"]):
            logger.info("Notification skipped for '%s': event rule is disabled", event_type)
            return []

        priority = int(rule["priority"]) if rule is not None else 0
        providers = await self._build_enabled_providers()
        if not providers:
            enabled, cfg = await self._get_pushover_row()
            has_creds = bool(
                str(cfg.get("user_key") or "").strip()
                and str(cfg.get("api_token") or "").strip()
            )
            if not enabled and has_creds:
                logger.warning(
                    "Pushover notification skipped for '%s': credentials exist but provider is disabled",
                    event_type,
                )
                await self.event_log.record(
                    "notification",
                    "warning",
                    "notification_skipped_disabled",
                    f"Skipped Pushover alert for '{event_type}': credentials are saved but Pushover provider is disabled",
                    {"event_type": event_type, "provider": "pushover"},
                )
            else:
                logger.info(
                    "Notification skipped for '%s': no enabled notification provider",
                    event_type,
                )
            return []

        inst_name = await self._get_instance_name()
        effective_title = self._format_title(title, inst_name)

        msg = NotificationMessage(
            event_type=event_type,
            title=effective_title,
            body=body,
            priority=priority,
            metadata=metadata or {},
        )
        results = await asyncio.gather(*(p.send(msg) for p in providers))
        for res in results:
            await self.event_log.record(
                "notification",
                "success" if res.success else "error",
                "notification_sent" if res.success else "notification_failed",
                f"{res.provider} notification for '{event_type}': "
                + ("delivered" if res.success else (res.error or "failed")),
                {
                    "provider": res.provider,
                    "event_type": event_type,
                    "priority": priority,
                    "status_code": res.status_code,
                    "error": res.error,
                },
            )
        return list(results)

    async def send_test(self, provider_type: str = "pushover", priority: int = 0) -> DeliveryResult:
        if provider_type not in ("pushover", "discord", "slack", "ntfy", "webhook"):
            return DeliveryResult(
                provider=provider_type,
                success=False,
                error=f"Unsupported provider '{provider_type}'",
            )
        enabled, cfg = await self._get_provider_row(provider_type)
        inst_name = await self._get_instance_name()
        provider = self._instantiate_provider(provider_type, cfg)
        assert provider is not None
        body = f"{provider_type.title()} alerts from '{inst_name}' are configured and working."
        if not enabled:
            body += f" (Note: {provider_type.title()} live alerts are currently disabled — enable {provider_type.title()} in Alerts to receive real events.)"
        msg = NotificationMessage(
            event_type="test_notification",
            title=f"{inst_name} — Test Notification",
            body=body,
            priority=priority,
        )
        res = await provider.send(msg)
        await self.event_log.record(
            "notification",
            "success" if res.success else "error",
            "notification_test",
            f"Test notification via {provider_type} ({inst_name}): "
            + ("delivered" if res.success else (res.error or "failed")),
            {
                "provider": res.provider,
                "status_code": res.status_code,
                "error": res.error,
                "instance_name": inst_name,
                "provider_enabled": enabled,
            },
        )
        return res
