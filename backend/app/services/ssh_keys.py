"""Per-instance Ed25519 SSH keypair management (Fernet-encrypted at rest) and Paramiko loader."""

from __future__ import annotations

import base64
import hashlib
import io
import os
from pathlib import Path

import paramiko
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519

from app.services.crypto import SecretBox


class SshKeyStore:
    """Manages WEBNUT's instance Ed25519 SSH keypair encrypted in WEBNUT_DATA_DIR."""

    def __init__(self, data_dir: Path, secret_box: SecretBox | None = None) -> None:
        self.data_dir = data_dir
        self.secret_box = secret_box or SecretBox(data_dir)
        self.encrypted_private_key_path = data_dir / "id_ed25519.enc"
        self.legacy_private_key_path = data_dir / "id_ed25519"
        self.public_key_path = data_dir / "id_ed25519.pub"

    def ensure_keypair(self) -> tuple[str, str]:
        """Load (or migrate) an encrypted Ed25519 keypair, generating one if absent."""
        self.data_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(self.data_dir, 0o700)
        except OSError:
            pass

        # Transparently migrate legacy plaintext id_ed25519 to Fernet-encrypted id_ed25519.enc
        if self.legacy_private_key_path.exists() and not self.encrypted_private_key_path.exists():
            legacy_priv = self.legacy_private_key_path.read_text(
                encoding="utf-8", errors="replace"
            ).strip()
            if legacy_priv:
                enc_blob = self.secret_box.encrypt_prefixed(legacy_priv)
                self.encrypted_private_key_path.write_text(enc_blob, encoding="utf-8")
                try:
                    os.chmod(self.encrypted_private_key_path, 0o600)
                except OSError:
                    pass
            try:
                self.legacy_private_key_path.unlink(missing_ok=True)
            except OSError:
                pass

        if self.encrypted_private_key_path.exists() and self.public_key_path.exists():
            enc_raw = self.encrypted_private_key_path.read_text(
                encoding="utf-8", errors="replace"
            ).strip()
            priv = self.secret_box.decrypt_or_plain(enc_raw).strip()
            pub = self.public_key_path.read_text(encoding="utf-8", errors="replace").strip()
            if priv and pub:
                return priv, pub

        key = ed25519.Ed25519PrivateKey.generate()
        priv_bytes = key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.OpenSSH,
            encryption_algorithm=serialization.NoEncryption(),
        )
        pub_bytes = key.public_key().public_bytes(
            encoding=serialization.Encoding.OpenSSH,
            format=serialization.PublicFormat.OpenSSH,
        )
        priv_str = priv_bytes.decode("utf-8").strip()
        pub_str = pub_bytes.decode("utf-8").strip() + " webnut@orchestrator"

        enc_blob = self.secret_box.encrypt_prefixed(priv_str)
        self.encrypted_private_key_path.write_text(enc_blob + "\n", encoding="utf-8")
        self.public_key_path.write_text(pub_str + "\n", encoding="utf-8")
        try:
            os.chmod(self.encrypted_private_key_path, 0o600)
            os.chmod(self.public_key_path, 0o644)
        except OSError:
            pass
        return priv_str, pub_str

    def get_private_key_pem(self) -> str:
        priv, _ = self.ensure_keypair()
        return priv

    def get_public_key(self) -> str:
        _, pub = self.ensure_keypair()
        return pub

    def get_fingerprint(self) -> str:
        pub = self.get_public_key()
        parts = pub.split()
        if len(parts) < 2:
            return ""
        try:
            raw = base64.b64decode(parts[1].encode("ascii"))
            digest = hashlib.sha256(raw).digest()
            b64 = base64.b64encode(digest).decode("ascii").rstrip("=")
            return f"SHA256:{b64}"
        except Exception:
            return ""


def load_paramiko_pkey(private_key_pem: str) -> paramiko.PKey:
    """Parse an OpenSSH or PEM private key string into a Paramiko PKey."""
    cleaned = private_key_pem.strip()
    if not cleaned:
        raise ValueError("Private SSH key is empty")
    for cls in (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey):
        try:
            return cls.from_private_key(io.StringIO(cleaned + "\n"))
        except Exception:
            continue
    raise ValueError("Unsupported or invalid SSH private key format (expected Ed25519, RSA, or ECDSA)")
