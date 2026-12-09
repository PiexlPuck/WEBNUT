"""Fernet symmetric encryption helper for optional saved SSH credentials."""

from __future__ import annotations

import os
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

ENC_PREFIX = "enc:v1:"


class SecretBox:
    """Encrypts and decrypts secrets using a key persisted in the data volume."""

    def __init__(self, data_dir: Path) -> None:
        self.key_path = data_dir / ".secret.key"
        self._fernet: Fernet | None = None

    def _get_fernet(self) -> Fernet:
        if self._fernet is not None:
            return self._fernet

        self.key_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.key_path.parent, 0o700)
        except OSError:
            pass
        if self.key_path.exists():
            key = self.key_path.read_bytes().strip()
        else:
            key = Fernet.generate_key()
            self.key_path.write_bytes(key)
        try:
            os.chmod(self.key_path, 0o600)
        except OSError:
            pass
        self._fernet = Fernet(key)
        return self._fernet

    def encrypt(self, plaintext: str) -> str:
        if not plaintext:
            return ""
        token = self._get_fernet().encrypt(plaintext.encode("utf-8"))
        return token.decode("ascii")

    def decrypt(self, ciphertext: str) -> str:
        if not ciphertext:
            return ""
        raw_ct = ciphertext[len(ENC_PREFIX) :] if ciphertext.startswith(ENC_PREFIX) else ciphertext
        try:
            raw = self._get_fernet().decrypt(raw_ct.encode("ascii"))
            return raw.decode("utf-8")
        except (InvalidToken, ValueError):
            return ""

    @staticmethod
    def is_prefixed_ciphertext(value: str) -> bool:
        return bool(value) and value.startswith(ENC_PREFIX)

    def encrypt_prefixed(self, plaintext: str) -> str:
        if not plaintext:
            return ""
        if plaintext.startswith(ENC_PREFIX):
            return plaintext
        return f"{ENC_PREFIX}{self.encrypt(plaintext)}"

    def decrypt_or_plain(self, value: str) -> str:
        if not value:
            return ""
        if value.startswith(ENC_PREFIX):
            return self.decrypt(value[len(ENC_PREFIX) :])
        return value
