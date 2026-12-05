"""A user's notebook at rest: sealed, so only the enclave can open it.

Two keys are needed to open it, and nobody holds both outside the enclave:
  - the user's key: derived in their browser from their name and passphrase (Argon2id, then HKDF; see
    web/crypto.js), sent only inside the end-to-end channel;
  - the master key: given to the enclave by the host at start (MIDWIFE_MASTER_KEY).
The enclave derives the sealing key from both (HKDF) and seals with AES-256-GCM. The notebook's id, which
the host stores it under, comes from the same name and passphrase by a separate derivation, and is bound
into the seal, so a sealed file only opens under its own id.

What this does and doesn't stop: the operator stores the sealed file and holds the master key, but never
the user's key (it never leaves the encrypted channel, and the passphrase never leaves the browser). With
the file and the master key alone they can't open it, and any edit makes it fail to open. They could,
though, try to guess the name and passphrase offline. The 12-character minimum and the slow, memory-hard
derivation make every guess expensive; a strong passphrase is what keeps the notebook shut.
A user who downloads their file can't open it outside the enclave either: it also needs the master key.
Lose the master key, and everyone's notebook is lost.
"""
import base64
import json
import os

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from . import channel

VERSION = 3
INFO = b"symposium-sealed-v3"


class VaultError(Exception):
    pass


def _key(master, user_key, salt):
    if len(master) != 32 or len(user_key) != 32:
        raise VaultError("bad key length")
    return AESGCM(HKDF(hashes.SHA256(), 32, salt, INFO).derive(master + user_key))


def _aad(user_id, salt):
    return f"{VERSION}|{user_id}|".encode() + salt


def seal(data, master, user_key, user_id, pad=False):
    """pad: spaces up to a size bucket (channel.pad; JSON ignores them), so a sealed record's size tells little."""
    salt, iv, pt = os.urandom(16), os.urandom(12), json.dumps(data, ensure_ascii=False).encode()
    ct = _key(master, user_key, salt).encrypt(iv, channel.pad(pt) if pad else pt, _aad(user_id, salt))
    return json.dumps({"symposium_sealed": VERSION, "salt": base64.b64encode(salt).decode(),
                       "iv": base64.b64encode(iv).decode(), "ct": base64.b64encode(ct).decode()})


def open_(blob, master, user_key, user_id):
    """Returns the data. VaultError if it isn't a sealed notebook, or was altered or moved to another id."""
    try:
        f = json.loads(blob)
        if f.get("symposium_sealed") != VERSION:
            raise VaultError("not a sealed notebook")
        salt, iv, ct = (base64.b64decode(f[k]) for k in ("salt", "iv", "ct"))
    except (ValueError, KeyError, TypeError, AttributeError):
        raise VaultError("not a sealed notebook")
    try:
        return json.loads(_key(master, user_key, salt).decrypt(iv, ct, _aad(user_id, salt)))
    except Exception:
        raise VaultError("the notebook file was altered")
