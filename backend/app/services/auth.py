"""Optional local Web UI authentication (scrypt password hashing, rate limiting & HMAC session cookies)."""

from __future__ import annotations

from collections import deque
import hashlib
import hmac
import secrets
import time
from typing import Any

from app.database import Database, utc_now_iso
from app.services.crypto import SecretBox

SESSION_COOKIE_NAME = "webnut_session"
SESSION_TTL_SEC = 7 * 24 * 3600  # 7 days
LOGIN_RATE_LIMIT_MAX_FAILURES = 8
LOGIN_RATE_LIMIT_WINDOW_SEC = 60.0


def _hash_password(password: str, salt_hex: str) -> str:
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=bytes.fromhex(salt_hex),
        n=16384,
        r=8,
        p=1,
        dklen=32,
    )
    return digest.hex()


class LoginRateLimiter:
    """In-memory sliding-window login brute-force limiter keyed by client IP."""

    def __init__(
        self,
        max_failures: int = LOGIN_RATE_LIMIT_MAX_FAILURES,
        window_sec: float = LOGIN_RATE_LIMIT_WINDOW_SEC,
    ) -> None:
        self.max_failures = max(1, int(max_failures))
        self.window_sec = max(1.0, float(window_sec))
        self._failures: dict[str, deque[float]] = {}

    def _prune(self, key: str, now_mono: float) -> deque[float]:
        bucket = self._failures.get(key)
        if bucket is None:
            return deque()
        cutoff = now_mono - self.window_sec
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if not bucket:
            self._failures.pop(key, None)
        return bucket

    def is_limited(self, client_ip: str) -> tuple[bool, int]:
        key = (client_ip or "unknown").strip() or "unknown"
        now_mono = time.monotonic()
        bucket = self._prune(key, now_mono)
        if len(bucket) >= self.max_failures:
            retry_after = max(1, int(round(self.window_sec - (now_mono - bucket[0]))))
            return True, retry_after
        return False, 0

    def record_failure(self, client_ip: str) -> None:
        key = (client_ip or "unknown").strip() or "unknown"
        now_mono = time.monotonic()
        bucket = self._prune(key, now_mono)
        if key not in self._failures:
            self._failures[key] = bucket
        bucket.append(now_mono)

    def clear(self, client_ip: str) -> None:
        key = (client_ip or "unknown").strip() or "unknown"
        self._failures.pop(key, None)


class AuthService:
    """Manages optional Web UI login state, encrypted session secrets, and signed session cookies."""

    def __init__(
        self,
        db: Database,
        secret_box: SecretBox | None = None,
        rate_limiter: LoginRateLimiter | None = None,
    ) -> None:
        self.db = db
        self.secret_box = secret_box
        self.rate_limiter = rate_limiter or LoginRateLimiter()

    def _encode_secret(self, raw_secret: str) -> str:
        if self.secret_box is not None:
            return self.secret_box.encrypt_prefixed(raw_secret)
        return raw_secret

    def _decode_secret(self, stored_value: str) -> str:
        if not stored_value:
            return ""
        if self.secret_box is not None:
            return self.secret_box.decrypt_or_plain(stored_value)
        return stored_value

    async def get_config_row(self) -> dict[str, Any]:
        row = await self.db.fetch_one("SELECT * FROM auth_config WHERE id = 1")
        if row is not None:
            raw_stored = str(row.get("session_secret") or "")
            if (
                self.secret_box is not None
                and raw_stored
                and not SecretBox.is_prefixed_ciphertext(raw_stored)
            ):
                enc = self._encode_secret(raw_stored)
                await self.db.execute(
                    "UPDATE auth_config SET session_secret = ? WHERE id = 1",
                    (enc,),
                )
                row["session_secret"] = enc
            return row
        now = utc_now_iso()
        secret = self._encode_secret(secrets.token_hex(32))
        await self.db.execute(
            """
            INSERT OR IGNORE INTO auth_config (
                id, enabled, username, password_hash, password_salt, session_secret, updated_at
            ) VALUES (1, 0, 'admin', '', '', ?, ?)
            """,
            (secret, now),
        )
        row = await self.db.fetch_one("SELECT * FROM auth_config WHERE id = 1")
        assert row is not None
        return row

    async def bootstrap_from_env(self, admin_user: str, admin_password: str) -> bool:
        """Enable Web UI authentication automatically if WEBNUT_ADMIN_PASSWORD is set and no password exists yet."""
        raw_pw = admin_password or ""
        if not raw_pw.strip():
            return False
        row = await self.get_config_row()
        if row.get("password_hash"):
            return False
        clean_user = (admin_user or "admin").strip() or "admin"
        pw_salt = secrets.token_hex(16)
        pw_hash = _hash_password(raw_pw, pw_salt)
        new_secret = self._encode_secret(secrets.token_hex(32))
        now = utc_now_iso()
        await self.db.execute(
            """
            UPDATE auth_config
            SET enabled = 1, username = ?, password_hash = ?, password_salt = ?, session_secret = ?, updated_at = ?
            WHERE id = 1
            """,
            (clean_user, pw_hash, pw_salt, new_secret, now),
        )
        return True

    async def is_enabled(self) -> bool:
        row = await self.get_config_row()
        return bool(row.get("enabled")) and bool(row.get("password_hash"))

    async def verify_credentials(self, username: str, password: str) -> bool:
        row = await self.get_config_row()
        expected_user = str(row.get("username") or "admin")
        pw_hash = str(row.get("password_hash") or "")
        pw_salt = str(row.get("password_salt") or "")
        if not pw_hash or not pw_salt:
            return False
        if not hmac.compare_digest(username.strip(), expected_user):
            return False
        candidate = _hash_password(password, pw_salt)
        return hmac.compare_digest(candidate, pw_hash)

    async def rotate_session_secret(self) -> str:
        """Rotate session_secret to immediately invalidate all issued HMAC session tokens."""
        raw_secret = secrets.token_hex(32)
        stored = self._encode_secret(raw_secret)
        await self.db.execute(
            "UPDATE auth_config SET session_secret = ?, updated_at = ? WHERE id = 1",
            (stored, utc_now_iso()),
        )
        return raw_secret

    async def create_session_token(
        self, username: str, ttl_sec: int = SESSION_TTL_SEC
    ) -> str:
        row = await self.get_config_row()
        secret = self._decode_secret(str(row.get("session_secret") or ""))
        if not secret:
            secret = await self.rotate_session_secret()
        exp_ts = int(time.time()) + max(60, ttl_sec)
        payload = f"{username.strip()}:{exp_ts}"
        sig = hmac.new(
            secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        return f"{payload}.{sig}"

    async def verify_session_token(self, token: str | None) -> str | None:
        if not token or "." not in token:
            return None
        try:
            payload, sig = token.rsplit(".", 1)
            username, exp_str = payload.rsplit(":", 1)
            exp_ts = int(exp_str)
        except ValueError:
            return None

        if exp_ts < int(time.time()):
            return None

        row = await self.get_config_row()
        secret = self._decode_secret(str(row.get("session_secret") or ""))
        expected_user = str(row.get("username") or "admin")
        if not secret or not hmac.compare_digest(username, expected_user):
            return None

        expected_sig = hmac.new(
            secret.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256
        ).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        return username

    async def update_config(
        self,
        enabled: bool,
        username: str,
        password: str = "",
        current_password: str = "",
    ) -> dict[str, Any]:
        row = await self.get_config_row()
        was_enabled = bool(row.get("enabled")) and bool(row.get("password_hash"))
        existing_user = str(row.get("username") or "admin")

        if was_enabled:
            if not current_password or not await self.verify_credentials(existing_user, current_password):
                raise PermissionError("Current password is required to modify or disable Web UI authentication.")

        clean_user = username.strip() or "admin"
        pw_hash = str(row.get("password_hash") or "")
        pw_salt = str(row.get("password_salt") or "")
        has_new_pw = bool(password and password != "********" and password.strip())

        if has_new_pw:
            pw_salt = secrets.token_hex(16)
            pw_hash = _hash_password(password, pw_salt)

        if enabled and not pw_hash:
            raise ValueError("A password is required when enabling Web UI login protection.")

        should_rotate = bool(
            has_new_pw
            or clean_user != existing_user
            or (was_enabled and not enabled)
            or (not was_enabled and enabled)
        )
        stored_secret = (
            self._encode_secret(secrets.token_hex(32))
            if should_rotate
            else str(row.get("session_secret") or self._encode_secret(secrets.token_hex(32)))
        )

        now = utc_now_iso()
        await self.db.execute(
            """
            UPDATE auth_config
            SET enabled = ?, username = ?, password_hash = ?, password_salt = ?, session_secret = ?, updated_at = ?
            WHERE id = 1
            """,
            (1 if enabled else 0, clean_user, pw_hash, pw_salt, stored_secret, now),
        )
        return await self.get_config_row()
