"""End-to-end channel between the browser and the enclave.

The enclave holds a P-256 key generated inside it at boot; its public half is bound into the
attestation document. Each browser session sends an ephemeral P-256 public key; both sides
derive the same AES-256-GCM key with ECDH + HKDF-SHA256 (salt = session id). Every message
carries a counter n, and each streamed reply chunk an index k, both bound into the AEAD, so the
host can't replay, reorder, drop, truncate or redirect them. Every plaintext is padded with spaces (which JSON
ignores) to a size bucket before sealing, both ways, so the host sees a record's bucket, not its length.
Browser side: web/crypto.js (WebCrypto, same parameters).
"""
import os

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

INFO = b"midwife-e2e-v1"


class EnclaveKey:
    def __init__(self):
        self._key = ec.generate_private_key(ec.SECP256R1())
        self.public_spki = self._key.public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)

    def session_key(self, client_pub_raw, sid):
        client = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), client_pub_raw)
        shared = self._key.exchange(ec.ECDH(), client)
        return AESGCM(HKDF(hashes.SHA256(), 32, sid.encode(), INFO).derive(shared))


MIN_BUCKET = 512


def pad(plaintext):
    """Pads to the next power of two, at least MIN_BUCKET bytes (web/crypto.js pads the same way)."""
    size = MIN_BUCKET
    while size < len(plaintext):
        size *= 2
    return plaintext + b" " * (size - len(plaintext))


def aad(sid, direction, n, k=0):
    return f"{sid}|{direction}|{n}|{k}".encode()


def seal(aead, sid, direction, n, plaintext, k=0):
    iv = os.urandom(12)
    return iv, aead.encrypt(iv, plaintext, aad(sid, direction, n, k))


def open_(aead, sid, direction, n, iv, ct, k=0):
    return aead.decrypt(iv, ct, aad(sid, direction, n, k))
