"""A user's experience at rest: sealed, so only the enclave can open it.

Two keys are needed to open it, and nobody holds both outside the enclave:
  - the user's key: derived in their browser from their passphrase (PBKDF2), sent only inside
    the end-to-end channel;
  - the master key: given to the enclave by the host at start (MIDWIFE_MASTER_KEY).
The enclave derives the sealing key from both (HKDF) and seals with AES-256-GCM.
The operator stores the sealed file and holds the master key, but never the user's key (it never
leaves the encrypted channel, and the passphrase never leaves the browser): with the file and the
master key alone they can't open it, and any edit makes it fail to open. A user who downloads
their file can't open it outside the enclave either: it also needs the master key.
Lose the master key, and everyone's experience is lost.
"""
import base64
import json
import os

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VERSION = 2
INFO = b"midwife-sealed-v2"


class VaultError(Exception):
    pass


def _key(master, user_key, salt):
    if len(master) != 32 or len(user_key) != 32:
        raise VaultError("bad key length")
    return AESGCM(HKDF(hashes.SHA256(), 32, salt, INFO).derive(master + user_key))


def seal(data, master, user_key, salt):
    iv = os.urandom(12)
    aad = f"{VERSION}|".encode() + salt
    ct = _key(master, user_key, salt).encrypt(iv, json.dumps(data, ensure_ascii=False).encode(), aad)
    return json.dumps({"midwife_sealed": VERSION, "salt": base64.b64encode(salt).decode(),
                       "iv": base64.b64encode(iv).decode(), "ct": base64.b64encode(ct).decode()})


def open_(blob, master, user_key):
    """Returns (data, salt). VaultError if it isn't sealed by Midwife, the passphrase is wrong, or it was altered."""
    try:
        f = json.loads(blob)
        if f.get("midwife_sealed") != VERSION:
            raise VaultError("not sealed by Midwife")
        salt, iv, ct = (base64.b64decode(f[k]) for k in ("salt", "iv", "ct"))
    except (ValueError, KeyError, TypeError):
        raise VaultError("not sealed by Midwife")
    try:
        return json.loads(_key(master, user_key, salt).decrypt(iv, ct, f"{VERSION}|".encode() + salt)), salt
    except Exception:
        raise VaultError("wrong passphrase, or the file was altered")
