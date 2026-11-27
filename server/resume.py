"""A dialogue that survives a restart of the enclave (idle sleep, a deploy, a crash).

Sessions live only in the enclave's memory. After every exchange the enclave seals the whole session state
(engine/session.py snapshot: the conversation, and the private items the person never sees, such as the
reader's notes on claims and tension) and sends the sealed copy to the browser inside the encrypted channel.
The browser keeps it and can neither read nor change it. If the enclave restarts, the page attests the new
enclave, opens a new channel and sends the copy back; the enclave opens it and the dialogue continues.

Sealing: AES-256-GCM under a key derived (HKDF, its own label) from the master key the host gives the enclave
at start, which survives restarts, and, when the dialogue keeps a notebook, also from the user's key. So a
notebook dialogue's copy is as hard to open as the notebook; one without a notebook rests on the master key,
which the operators hold: its safety rests on the copy never leaving the browser except to the enclave.
The format version, creation time, pack fingerprint, character id and notebook id are authenticated. A copy is refused if
it was altered, is older than MAX_AGE, came from another pack, or has an unknown version.

The state is compressed (zlib) before sealing. Length can leak something about compressed content when an
attacker can mix chosen text with the secret; here nobody but the person writes into the conversation.

Replay: a copy is a snapshot, and an older one is still valid until it expires. Replaying it only rewinds the
person's own conversation (including any misuse strikes, which a fresh conversation also clears). It can't
put words in the character's mouth: only content the enclave sealed is accepted.
"""
import base64
import json
import os
import time
import zlib

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

VERSION = 1
INFO = b"midwife-resume-v1"
MAX_AGE = 24 * 3600
SKEW = 300                       # a copy from the future (clock skew) is accepted this far ahead


class ResumeError(Exception):
    def __init__(self, msg, code):
        super().__init__(msg)
        self.code = code


def _key(master, user_key, salt):
    if len(master) != 32 or (user_key and len(user_key) != 32):
        raise ResumeError("bad key length", "resume_bad")
    return AESGCM(HKDF(hashes.SHA256(), 32, salt, INFO).derive(master + (user_key or b"")))


def _aad(created, pack_sha256, user_id, salt, character=None):
    # a copy with no character (sealed before there were several) keeps its original form
    return (f"{VERSION}|{created}|{pack_sha256}|{user_id or ''}|" + (f"c={character}|" if character else "")).encode() + salt


def character(blob):
    """The character a copy says it belongs to (None: the default). Only a hint for finding the pack: open_
    checks it, since it is sealed into the copy."""
    try:
        c = json.loads(blob).get("character")
        return c if isinstance(c, str) else None
    except (ValueError, AttributeError):
        return None


def seal(state, master, pack_sha256, user_key=None, user_id=None, now=None, character=None):
    created, salt, iv = int(now or time.time()), os.urandom(16), os.urandom(12)
    pt = zlib.compress(json.dumps(state, ensure_ascii=False, separators=(",", ":")).encode(), 9)
    ct = _key(master, user_key, salt).encrypt(iv, pt, _aad(created, pack_sha256, user_id, salt, character))
    return json.dumps({"midwife_resume": VERSION, "created": created, "pack": pack_sha256,
                       **({"character": character} if character else {}),
                       "salt": base64.b64encode(salt).decode(), "iv": base64.b64encode(iv).decode(),
                       "ct": base64.b64encode(ct).decode()}, separators=(",", ":"))


def open_(blob, master, pack_sha256, user_key=None, user_id=None, now=None, character=None):
    """Returns the state. ResumeError (with a code the page can act on) if it can't be resumed. character: the
    one the caller is resuming; the copy must be bound to it (a copy with none counts as the caller's)."""
    try:
        f = json.loads(blob)
        version, created, pack = f.get("midwife_resume"), int(f["created"]), str(f["pack"])
        bound = f.get("character")
        salt, iv, ct = (base64.b64decode(f[k]) for k in ("salt", "iv", "ct"))
    except (ValueError, KeyError, TypeError, AttributeError):
        raise ResumeError("not a saved conversation", "resume_bad")
    if version != VERSION:
        raise ResumeError("saved by another version of the server", "resume_version")
    age = (now or time.time()) - created
    if age > MAX_AGE or age < -SKEW:
        raise ResumeError("the saved conversation is too old", "resume_expired")
    if bound is not None and bound != character:
        raise ResumeError("the saved conversation is with another character", "resume_bad")
    if pack != pack_sha256:
        raise ResumeError("the character's instructions have changed since", "resume_pack")
    try:
        pt = _key(master, user_key, salt).decrypt(iv, ct, _aad(created, pack, user_id, salt, bound))
        return json.loads(zlib.decompress(pt))
    except ResumeError:
        raise
    except Exception:
        raise ResumeError("the saved conversation was altered, or belongs to another notebook", "resume_bad")
