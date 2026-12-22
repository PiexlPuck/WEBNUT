"""End-to-end encrypted pairing and session cryptography for ESP32-S3 satellites.

Protocol summary (must match firmware/esp32-s3-satellite/include/config.h and
src/crypto_engine.cpp byte-for-byte):
  - Key exchange: NIST P-256 (SECP256R1) ephemeral ECDH, uncompressed 65-byte SEC1 keys.
  - Pairing auth: HMAC-SHA256 keyed by the out-of-band WebNUT join token (`wnjt_...`).
  - KDF: RFC 5869 HKDF-SHA256.
  - AEAD: AES-256-GCM with 12-byte deterministic nonces and 16-byte tag appended.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

PROTOCOL_VERSION = 1

JOIN_MAC_PREFIX = b"webnut-sat-join-v1|"
MASTER_D2S_PREFIX = b"webnut-sat-v1|master-d2s|"
MASTER_S2D_PREFIX = b"webnut-sat-v1|master-s2d|"
MASTER_REV_PREFIX = b"webnut-sat-v1|master-rev|"
PAIR_CONFIRM_PREFIX = b"webnut-sat-v1|pair-confirm|"
REVOKE_AAD_PREFIX = b"webnut-sat-v1|revoke|"
SESS_D2S_PREFIX = b"webnut-sat-v1|sess-d2s|"
SESS_S2D_PREFIX = b"webnut-sat-v1|sess-s2d|"
FRAME_AAD_PREFIX = "webnut-sat-v1|frame|"

PAIR_NONCE_PREFIX = b"PAIR"
REVOKE_NONCE_PREFIX = b"RVK1"
D2S_NONCE_PREFIX = b"D2S\x01"
S2D_NONCE_PREFIX = b"S2D\x01"


def b64_encode(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def b64_decode_strict(data: str, expected_len: int | None = None, label: str = "field") -> bytes:
    try:
        raw = base64.b64decode(data.encode("ascii"), validate=True)
    except Exception as exc:
        raise ValueError(f"Invalid base64 encoding for {label}") from exc
    if expected_len is not None and len(raw) != expected_len:
        raise ValueError(f"Invalid length for {label}: expected {expected_len} bytes, got {len(raw)}")
    return raw


def generate_p256_keypair() -> tuple[ec.EllipticCurvePrivateKey, bytes]:
    """Generate an ephemeral NIST P-256 keypair and return `(priv, pub_65_uncompressed)`."""
    priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    return priv, pub_bytes


def compute_ecdh_shared_secret(
    priv_key: ec.EllipticCurvePrivateKey, peer_pub_65: bytes
) -> bytes:
    """Compute the 32-byte raw big-endian X-coordinate ECDH shared secret."""
    if len(peer_pub_65) != 65 or peer_pub_65[0] != 0x04:
        raise ValueError("Peer public key must be 65-byte uncompressed SEC1 P-256 point")
    try:
        peer_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), peer_pub_65)
    except Exception as exc:
        raise ValueError("Invalid P-256 peer public key point") from exc
    secret = priv_key.exchange(ec.ECDH(), peer_pub)
    if len(secret) != 32:
        raise ValueError("Unexpected ECDH shared secret length")
    return secret


def _hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=length,
        salt=salt,
        info=info,
    )
    return hkdf.derive(ikm)


def compute_join_mac(
    join_token: str,
    device_id: str,
    node_name: str,
    client_pub_65: bytes,
    client_nonce_16: bytes,
) -> bytes:
    """Compute HMAC-SHA256 authenticating a satellite pairing request."""
    msg = (
        JOIN_MAC_PREFIX
        + device_id.encode("utf-8")
        + b"|"
        + node_name.encode("utf-8")
        + b"|"
        + client_pub_65
        + client_nonce_16
    )
    return hmac.new(join_token.encode("utf-8"), msg, hashlib.sha256).digest()


def verify_join_mac(
    join_token: str,
    device_id: str,
    node_name: str,
    client_pub_65: bytes,
    client_nonce_16: bytes,
    provided_mac_32: bytes,
) -> bool:
    """Constant-time verification of a satellite pairing HMAC."""
    expected = compute_join_mac(join_token, device_id, node_name, client_pub_65, client_nonce_16)
    return hmac.compare_digest(expected, provided_mac_32)


@dataclass(frozen=True, slots=True)
class SatelliteMasterKeys:
    k_dev_to_srv: bytes
    k_srv_to_dev: bytes
    k_revoke: bytes

    def to_json(self) -> str:
        return json.dumps(
            {
                "k_dev_to_srv": b64_encode(self.k_dev_to_srv),
                "k_srv_to_dev": b64_encode(self.k_srv_to_dev),
                "k_revoke": b64_encode(self.k_revoke),
            }
        )

    @classmethod
    def from_json(cls, raw_json: str) -> "SatelliteMasterKeys":
        data = json.loads(raw_json)
        return cls(
            k_dev_to_srv=b64_decode_strict(str(data["k_dev_to_srv"]), 32, "k_dev_to_srv"),
            k_srv_to_dev=b64_decode_strict(str(data["k_srv_to_dev"]), 32, "k_srv_to_dev"),
            k_revoke=b64_decode_strict(str(data["k_revoke"]), 32, "k_revoke"),
        )


def derive_master_keys(
    shared_z: bytes,
    join_token: str,
    client_nonce_16: bytes,
    server_nonce_16: bytes,
    device_id: str,
) -> SatelliteMasterKeys:
    """Derive 3 independent 256-bit master keys from ECDH shared secret and join token."""
    if len(shared_z) != 32:
        raise ValueError("shared_z must be 32 bytes")
    if len(client_nonce_16) != 16 or len(server_nonce_16) != 16:
        raise ValueError("Pairing nonces must be 16 bytes")
    ikm = shared_z + hashlib.sha256(join_token.encode("utf-8")).digest()
    salt = client_nonce_16 + server_nonce_16
    dev_bytes = device_id.encode("utf-8")
    return SatelliteMasterKeys(
        k_dev_to_srv=_hkdf_sha256(ikm, salt, MASTER_D2S_PREFIX + dev_bytes, 32),
        k_srv_to_dev=_hkdf_sha256(ikm, salt, MASTER_S2D_PREFIX + dev_bytes, 32),
        k_revoke=_hkdf_sha256(ikm, salt, MASTER_REV_PREFIX + dev_bytes, 32),
    )


def _gcm_encrypt_json(key: bytes, nonce: bytes, aad: bytes, payload: dict[str, Any]) -> str:
    plaintext = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    ct_and_tag = AESGCM(key).encrypt(nonce, plaintext, aad)
    return b64_encode(ct_and_tag)


def _gcm_decrypt_json(key: bytes, nonce: bytes, aad: bytes, ct_b64: str) -> dict[str, Any]:
    ct_and_tag = b64_decode_strict(ct_b64, label="ct")
    if len(ct_and_tag) < 16:
        raise ValueError("Ciphertext too short for AES-GCM tag")
    try:
        plaintext = AESGCM(key).decrypt(nonce, ct_and_tag, aad)
    except InvalidTag as exc:
        raise ValueError("AES-GCM authentication failed") from exc
    data = json.loads(plaintext.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Decrypted payload must be a JSON object")
    return data


def seal_pair_confirm(
    k_srv_to_dev: bytes,
    device_id: str,
    client_nonce_16: bytes,
    server_nonce_16: bytes,
    payload: dict[str, Any],
) -> str:
    nonce = PAIR_NONCE_PREFIX + server_nonce_16[:8]
    aad = PAIR_CONFIRM_PREFIX + device_id.encode("utf-8") + b"|" + client_nonce_16 + server_nonce_16
    return _gcm_encrypt_json(k_srv_to_dev, nonce, aad, payload)


def open_pair_confirm(
    k_srv_to_dev: bytes,
    device_id: str,
    client_nonce_16: bytes,
    server_nonce_16: bytes,
    confirm_ct_b64: str,
) -> dict[str, Any]:
    nonce = PAIR_NONCE_PREFIX + server_nonce_16[:8]
    aad = PAIR_CONFIRM_PREFIX + device_id.encode("utf-8") + b"|" + client_nonce_16 + server_nonce_16
    return _gcm_decrypt_json(k_srv_to_dev, nonce, aad, confirm_ct_b64)


def seal_revocation_receipt(
    k_revoke: bytes,
    device_id: str,
    client_nonce_16: bytes,
    server_nonce_16: bytes,
    reason: str = "revoked_by_server",
) -> str:
    nonce = REVOKE_NONCE_PREFIX + server_nonce_16[:8]
    aad = REVOKE_AAD_PREFIX + device_id.encode("utf-8") + b"|" + client_nonce_16 + server_nonce_16
    return _gcm_encrypt_json(k_revoke, nonce, aad, {"action": "unpair", "reason": reason})


def open_revocation_receipt(
    k_revoke: bytes,
    device_id: str,
    client_nonce_16: bytes,
    server_nonce_16: bytes,
    ct_b64: str,
) -> dict[str, Any]:
    nonce = REVOKE_NONCE_PREFIX + server_nonce_16[:8]
    aad = REVOKE_AAD_PREFIX + device_id.encode("utf-8") + b"|" + client_nonce_16 + server_nonce_16
    return _gcm_decrypt_json(k_revoke, nonce, aad, ct_b64)


def derive_session_keys(
    master: SatelliteMasterKeys,
    session_id: str,
    client_nonce_16: bytes,
    server_nonce_16: bytes,
) -> tuple[bytes, bytes]:
    """Derive per-session `(sk_d2s, sk_s2d)` keys for a single WebSocket connection."""
    if len(client_nonce_16) != 16 or len(server_nonce_16) != 16:
        raise ValueError("Session nonces must be 16 bytes")
    sess_salt = client_nonce_16 + server_nonce_16
    sid_bytes = session_id.encode("utf-8")
    sk_d2s = _hkdf_sha256(master.k_dev_to_srv, sess_salt, SESS_D2S_PREFIX + sid_bytes, 32)
    sk_s2d = _hkdf_sha256(master.k_srv_to_dev, sess_salt, SESS_S2D_PREFIX + sid_bytes, 32)
    return sk_d2s, sk_s2d


class SatelliteCipherSession:
    """Stateful AES-256-GCM session with strictly monotonic anti-replay counters."""

    def __init__(
        self,
        session_id: str,
        sk_tx: bytes,
        sk_rx: bytes,
        tx_dir: str,
        rx_dir: str,
    ) -> None:
        if tx_dir not in ("d2s", "s2d") or rx_dir not in ("d2s", "s2d") or tx_dir == rx_dir:
            raise ValueError("Invalid session directions")
        self.session_id = session_id
        self.sk_tx = sk_tx
        self.sk_rx = sk_rx
        self.tx_dir = tx_dir
        self.rx_dir = rx_dir
        self.tx_seq = 0
        self.last_rx_seq = 0

    @staticmethod
    def _frame_nonce(direction: str, seq: int) -> bytes:
        prefix = D2S_NONCE_PREFIX if direction == "d2s" else S2D_NONCE_PREFIX
        return prefix + int(seq).to_bytes(8, "big")

    def _frame_aad(self, direction: str, seq: int) -> bytes:
        return f"{FRAME_AAD_PREFIX}{self.session_id}|{direction}|{seq}".encode("utf-8")

    def seal_frame(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Encrypt `payload` with the next strictly increasing TX sequence number."""
        self.tx_seq += 1
        seq = self.tx_seq
        nonce = self._frame_nonce(self.tx_dir, seq)
        aad = self._frame_aad(self.tx_dir, seq)
        ct_b64 = _gcm_encrypt_json(self.sk_tx, nonce, aad, payload)
        return {"type": "enc", "seq": seq, "ct": ct_b64}

    def open_frame(self, envelope: dict[str, Any]) -> dict[str, Any]:
        """Validate envelope, enforce monotonic RX sequence, and decrypt JSON payload."""
        if not isinstance(envelope, dict) or envelope.get("type") != "enc":
            raise ValueError("Expected encrypted frame envelope")
        seq = envelope.get("seq")
        if not isinstance(seq, int) or isinstance(seq, bool) or seq <= self.last_rx_seq:
            raise ValueError(f"Replayed or out-of-order frame sequence: {seq} (last={self.last_rx_seq})")
        ct_b64 = envelope.get("ct")
        if not isinstance(ct_b64, str) or not ct_b64:
            raise ValueError("Missing ciphertext in encrypted frame")
        nonce = self._frame_nonce(self.rx_dir, seq)
        aad = self._frame_aad(self.rx_dir, seq)
        payload = _gcm_decrypt_json(self.sk_rx, nonce, aad, ct_b64)
        self.last_rx_seq = seq
        return payload
