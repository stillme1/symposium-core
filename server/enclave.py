"""The engine inside a Nitro Enclave. It handles everything that touches a user's data, and nothing
specific to any character: the packs (each character's self, helpers and notebook rules) arrive from outside.

The host can talk to this process only over vsock, in these ops:
  configure  {api_keys, master_key, packs: {id: pack}, [aws_credentials]}  -> keys and the private packs, one per
             character (re-sent to refresh). aws_credentials: the server's temporary AWS credentials, for Polly
             (server/tts.py); sent alone, they only replace the expiring ones. Which models run, and the providers' addresses, are fixed in the image, not set by the
             host; only a pack may name its tension check's model (engine/session.py), and the pack's fingerprint
             is in the attestation.
  hello      {nonce}  -> signed attestation document binding our public key, and in its user_data
             {"packs": {id: sha256}}: the fingerprint of every private pack in use (engine/pack.py)
  msg        {sid, n, iv, ct, [pub], [user_id], [stored]}  -> one end-to-end encrypted message.
             The host attaches `stored`: the user's sealed notebook, which it can't open. `user_id`
             is derived in the browser from the name and passphrase (web/crypto.js).
             The reply comes back as encrypted chunks, one per line, numbered k = 0, 1, ...; the
             last has "done": true and may carry, OUTSIDE the encryption, `store` (a sealed blob to
             save), `delete_user` (erase everything for that user), `training` (a text the user
             chose to give for training, exactly as they saw it: the operator reads it) or `shared` (a
             conversation the user chose to send to the builder, in test mode: the operator reads it).
             Every encrypted record is padded to a fixed size bucket (channel.pad), so its length tells little.
Inside an encrypted msg, the browser sends JSON:
  {"type": "start", "character": id, "memory": bool, "user_key": b64, "create": bool, "today": "YYYY-MM-DD",
   ["test": true]}
             character: which pack runs the dialogue (unknown ids are refused). A notebook belongs to one
             character: it is stamped with the character's id when created and opens only for it. The page
             also derives a separate notebook id per character (web/crypto.js), so they are stored apart.
             test: the page is in test mode (?test=1), where the person may send the conversation to the builder.
  {"type": "say", "text": "...", ["speak": true]}   with speak (Talk mode), the reply's audio comes in the same
             stream: records {"audio": b64, "seg", "end"}, the first sentence as soon as it is written (server/tts.py)
  {"type": "speak", "text": "..."}   one of the character's replies, read aloud whole: audio records, then {"ok"}
  {"type": "share_redacted"} (the dialogue with details removed)   {"type": "summary"}   {"type": "explain"}   {"type": "move_on"} ("Step back" on the page)   {"type": "insight"}   {"type": "end"}
  {"type": "save"}   a notebook dialogue: add it so far to the notebook (sealed for the host), and carry on
             "say" and "save" are exchanges: their last chunk carries "exchange": 1 outside the encryption, for the
             host to count (accounts); when the host sends "capped": true, both are refused (code "cap")
  {"type": "keep_training"}       after "end": release the training text it showed, once
  {"type": "share_preview"}       test mode only: the exact text "share" would send (the visible conversation)
  {"type": "share"}               test mode only: release that text, exactly as previewed
  {"type": "resume", "blob": "...", ["user_key": b64]}   continue a dialogue after a restart (server/resume.py);
             every reply that changes the dialogue carries "resume": the latest sealed copy, for the browser to keep
  {"type": "experience_view", "user_key": b64}      (each experience_* op carries "character", as for start)
  {"type": "experience_delete", "user_key": b64, "kind": "diary"|"relationship", "entry": id}
  {"type": "experience_settings", "user_key": b64, "share_diary": bool}
  {"type": "experience_delete_all", "user_key": b64}
Nothing is logged and nothing is written to disk. Sessions live in memory and expire.

  python -m server.enclave                 (in the enclave image)
  MIDWIFE_DEV=1 python -m server.enclave   (local: TCP 127.0.0.1:5005, dev attestation)
"""
import base64
import hashlib
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
from datetime import date

from . import attestation, channel, netutil, resume, tts, vault, voice

DEV = os.getenv("MIDWIFE_DEV") == "1"
PORT = int(os.getenv("ENCLAVE_PORT", "5005"))
IDLE_SECONDS = 2 * 3600
IDLE_NO_DIALOGUE = 15 * 60      # a slot with no dialogue running (not started, ended, or a one-off request)
MAX_SESSIONS = int(os.getenv("MAX_SESSIONS", "500"))
MAX_REQUEST = 8 * 1024 * 1024

KEY = channel.EnclaveKey()
ATTEST = attestation.DevAttestor() if DEV else attestation.nsm_attestation
sessions, lock = {}, threading.Lock()
STATE = {"master": None, "chars": {}}    # chars: {id: {"pack", "sha"}}
CHAR_ID = re.compile(r"^[a-z0-9_]{1,32}$")
MAX_USER_DATA = 512        # the Nitro Security Module's limit on user_data
engine = None         # imported after configure


def _b64d(s):
    return base64.b64decode(s or "")


def configure(req):
    global engine
    if req.get("aws_credentials"):          # the server's temporary AWS credentials, for Polly (server/tts.py)
        try:
            tts.set_credentials(req["aws_credentials"])
        except ValueError as e:
            return {"error": str(e)}
        if not req.get("api_keys"):         # a refresh, before they expire: nothing else changes
            return {"ok": True, "speak": tts.available()}
    keys = {k: v for k, v in (req.get("api_keys") or {}).items()
            if k in ("ANTHROPIC_API_KEY", "DEEPGRAM_API_KEY") and v}
    if not keys:
        return {"error": "no api keys"}
    master = bytes.fromhex(req.get("master_key") or "")
    if len(master) != 32:
        return {"error": "master_key must be 32 bytes (64 hex characters)"}
    from engine import pack as pack_mod, session as session_mod
    raw = req.get("packs") or {}
    if not isinstance(raw, dict) or not all(CHAR_ID.match(str(c)) for c in raw):
        return {"error": "packs must be {id: pack}, ids of a-z, 0-9 and _"}
    try:
        chars = {c: {"pack": pack_mod.Pack(p)} for c, p in raw.items() if p}
    except pack_mod.PackError as e:
        return {"error": f"bad pack: {e}"}
    for v in chars.values():
        v["sha"] = v["pack"].fingerprint()
    if len(_user_data({c: v["sha"] for c, v in chars.items()})) > MAX_USER_DATA:
        return {"error": "too many packs for the attestation's user_data"}
    os.environ.update(keys)
    STATE.update(master=master, chars=chars)
    engine = session_mod
    return {"ok": True, "dev": DEV, "speak": tts.available(), "packs": {c: {"version": v["pack"].version, "sha256": v["sha"]} for c, v in chars.items()}}


def _user_data(packs):
    return json.dumps({"packs": packs}, separators=(",", ":"), sort_keys=True).encode()


def _char(cid):
    """(id, {"pack", "sha"}) for a character id. None if there's no such character. With no pack loaded at all,
    every valid id gets the fallback, which can only say it's resting."""
    if not isinstance(cid, str) or not CHAR_ID.match(cid):
        return None
    if not STATE["chars"]:
        from engine import pack as pack_mod
        fb = pack_mod.fallback()
        return cid, {"pack": fb, "sha": fb.fingerprint()}
    return (cid, STATE["chars"][cid]) if cid in STATE["chars"] else None


def hello(req):
    nonce = _b64d(req.get("nonce", ""))
    if not 16 <= len(nonce) <= 64:
        return {"error": "nonce must be 16-64 bytes"}
    user_data = _user_data({c: v["sha"] for c, v in STATE["chars"].items()})
    out = {"attestation": attestation.b64(ATTEST(public_key=KEY.public_spki, nonce=nonce, user_data=user_data)), "dev": DEV}
    if DEV:
        out["dev_root_sha256"] = hashlib.sha256(ATTEST.root_der).hexdigest()
        out["dev_pcr0"] = attestation.DEV_PCR0.hex()
    return out


def _expire():
    now = time.time()
    with lock:
        for sid in [s for s, v in sessions.items()
                    if now - v["seen"] > (IDLE_SECONDS if v.get("session") else IDLE_NO_DIALOGUE)]:
            del sessions[sid]


def _make_room():
    """Called with `lock` held when the slots are full: frees the least recently used slot with no dialogue running
    (not started, ended, or a one-off request), so that cheap new channels can never lock out a dialogue. False if
    every slot holds a dialogue."""
    idle = [(v["seen"], sid) for sid, v in sessions.items() if not v.get("session") and not v["lock"].locked()]
    if not idle:
        return False
    del sessions[min(idle)[1]]
    return True


# ---------------------------------------------------------------- the user's sealed notebook

class NoNotebook(vault.VaultError):
    code = "no_notebook"


def _open_user(m, user_id, stored, cid):
    """Returns (user_data, user_key). Raises vault.VaultError. The id comes from the name and passphrase,
    so a wrong passphrase finds nothing: it looks exactly like a name with no notebook. Another character's
    notebook looks the same way."""
    if not user_id or len(user_id) != 64:
        raise vault.VaultError("missing user id")
    user_key = _b64d(m.get("user_key"))
    if not stored:
        raise NoNotebook("no notebook with that name and passphrase")
    data = vault.open_(stored, STATE["master"], user_key, user_id)
    if data.get("character") != cid:
        raise NoNotebook("no notebook with that name and passphrase")
    return data, user_key


def _err(e):
    return {"error": str(e), **({"code": e.code} if getattr(e, "code", None) else {})}


def _seal(user_id, user_key, data):
    return {"user_id": user_id, "blob": vault.seal(data, STATE["master"], user_key, user_id)}


def _new_user(cid):
    return {"version": 1, "character": cid, "experience": {}, "settings": {"share_diary": True}}


UNKNOWN = {"error": "no such character", "code": "unknown_character"}
CAPPED = {"error": "this week's exchanges are used up", "code": "cap"}   # the host says so (accounts, its weekly cap)
COUNTED = ("say", "save")       # exchanges: marked outside the encryption on the last chunk, for the host to count


def _latest_notebook(st, stored):
    """The user's notebook as stored now, so that what they deleted or changed during the dialogue (on another
    channel) stays so when the dialogue is added. The copy loaded at start is used only for a notebook created in
    this dialogue and not saved yet. None if the notebook was erased meanwhile."""
    if stored:
        data = vault.open_(stored, STATE["master"], st["user_key"], st["user_id"])
        if data.get("character") != st.get("character"):
            raise vault.VaultError("the stored notebook belongs to another character")
        return data
    if st.get("created") is False:              # it existed when the dialogue began, and is gone now
        return None
    return st["session"].user


# ---------------------------------------------------------------- chat history
# One sealed copy per notebook (so per user and character), sealed like the notebook (master key + the user's key),
# holding the visible conversation of each dialogue. It is replaced after each Save or End. Where it's kept is a
# setting inside the sealed notebook: "host" (the host stores it at history/<notebook id>.json, the default) or
# "device" (the page downloads a sealed file of each dialogue at End; the host keeps nothing).
HISTORY_MODES = ("host", "device")
HISTORY_MAX = 1_000_000          # characters of the copy: the oldest dialogues go first, so it always fits a request


def _hist_id(user_id):
    return "history|" + user_id


def _history_mode(user):
    return (user or {}).get("settings", {}).get("history", "host")


def _history_view(m, user_id, user_key, data, stored_history):
    """The dialogues, newest first: from the files the person chose (device), else from the host's copy."""
    files = m.get("files")
    blobs = [str(f) for f in files[:50]] if isinstance(files, list) else [stored_history] if stored_history else []
    out = []
    for b in blobs:
        h = vault.open_(b, STATE["master"], user_key, _hist_id(user_id))
        if h.get("character") != data.get("character"):
            raise vault.VaultError("that history belongs to another notebook")
        out += h.get("sessions", [])
    return sorted(out, key=lambda x: (x.get("date") or "", x.get("started") or 0), reverse=True)


def _save_history(st, s, out, ending):
    """Adds this dialogue (as the person saw it) to the history; never blocks the notebook's save."""
    log = [["me" if who == "User" else "ai", text] for _, who, text in s.convo]
    if not log or not st.get("user_key"):
        return None
    if not st.get("hid"):
        st["hid"] = secrets.token_hex(8)
    rec = {"id": st["hid"], "date": st.get("today"), "started": st.setdefault("started", int(time.time())), "log": log}
    key, hid = st["user_key"], _hist_id(st["user_id"])
    if _history_mode(s.user) == "device":
        if ending:
            out["history_file"] = vault.seal({"character": st["character"], "sessions": [rec]}, STATE["master"], key, hid)
        return None
    if not st.get("history_asked"):          # the host didn't send its copy: replacing it would lose the rest
        out["history_error"] = "the stored history wasn't sent"
        return None
    sessions = []
    try:
        if st.get("history_stored"):
            h = vault.open_(st["history_stored"], STATE["master"], key, hid)
            sessions = [x for x in h.get("sessions", []) if x.get("id") != rec["id"]]
    except vault.VaultError as e:            # never overwrite a copy that couldn't be read
        out["history_error"] = str(e)
        return None
    sessions.append(rec)
    while len(sessions) > 1 and len(json.dumps(sessions, ensure_ascii=False)) > HISTORY_MAX:
        sessions.pop(0)
    return {"user_id": st["user_id"],
            "blob": vault.seal({"character": st["character"], "sessions": sessions}, STATE["master"], key, hid)}


def _experience_op(m, user_id, stored, side, history=None):
    from engine import experience as X
    t = m.get("type")
    ch = _char(m.get("character"))
    if not ch:
        return UNKNOWN
    data, user_key = _open_user(m, user_id, stored, ch[0])
    exp = data.setdefault("experience", {})
    if t == "experience_view":
        return {"experience": {k: X.view(X.validate(rec, k)) for k, rec in exp.items()},
                "settings": data.get("settings", {})}
    if t == "experience_delete":
        kind = m.get("kind")
        if kind not in exp or not X.delete_entry(exp[kind], str(m.get("entry"))):
            return {"error": "no such entry"}
        side["store"] = _seal(user_id, user_key, data)
        return {"ok": True}
    if t == "experience_settings":
        settings = data.setdefault("settings", {})
        if "share_diary" in m:
            settings["share_diary"] = bool(m.get("share_diary"))
        if m.get("history") in HISTORY_MODES:
            settings["history"] = m["history"]
            if m["history"] == "device":
                side["delete_history"] = user_id   # device-only: the host keeps no copy from now on
        side["store"] = _seal(user_id, user_key, data)
        return {"ok": True}
    if t == "experience_history":
        return {"sessions": _history_view(m, user_id, user_key, data, history)}
    if t == "experience_delete_all":
        side["delete_user"] = user_id          # the key opened it, so it's theirs to erase (its history with it)
        return {"ok": True}
    return {"error": "unknown type"}


# ---------------------------------------------------------------- the dialogue

def _say(s, text):
    t0, first = time.monotonic(), None
    for chunk in s.respond_stream(text):
        if first is None and chunk.strip():
            first = time.monotonic() - t0
        yield {"delta": chunk}
    if os.getenv("MIDWIFE_TIMING") == "1":      # local diagnosis only: times, never content
        print(f"[timing] TURN: first words {first if first is None else round(first, 2)}s after the message, "
              f"done {time.monotonic() - t0:.2f}s", file=sys.stderr, flush=True)
    last = s.log[-1] if s.log else {}
    # the reply as the person sees it: with the crisis line, if code added it, inside this record (never one of its own)
    yield {"reply": last.get("sent", ""), "timing_ms": last.get("timing_ms"), "warning": last.get("warning"),
           "closed": last.get("closed", False)}


def _shareable(st):
    """Test mode: the visible conversation, as the person saw it, for them to send to the builder."""
    s, name = st["session"], st["session"].name
    return {"character": st["character"], "turns": s.turn,
            "text": "\n\n".join(f"{'Me' if who == 'User' else name}: {text}" for _, who, text in s.convo)}


def handle_inner(st, m, user_id, stored, side):
    t = m.get("type")
    if t and t.startswith("experience_"):
        try:
            return _experience_op(m, user_id, stored, side, st.get("history_stored"))
        except vault.VaultError as e:
            return _err(e)
    if t == "start":
        if st.get("session"):
            return {"error": "already started"}
        ch = _char(m.get("character"))
        if not ch:
            return UNKNOWN
        cid, char = ch
        user = None
        if m.get("memory"):
            try:
                if m.get("create"):
                    if stored:
                        return {"error": "a notebook with that name and passphrase already exists: open it instead",
                                "code": "exists"}
                    if not user_id or len(user_id) != 64:
                        return {"error": "missing user id"}
                    user, st["user_key"] = _new_user(cid), _b64d(m.get("user_key"))
                    user["settings"]["share_diary"] = bool(m.get("share_diary", True))
                    user["settings"]["history"] = m.get("history") if m.get("history") in HISTORY_MODES else "host"
                    st["created"] = True
                else:
                    user, st["user_key"] = _open_user(m, user_id, stored, cid)
                    st["created"] = False
            except vault.VaultError as e:
                return _err(e)
            st["user_id"] = user_id
        st["session"], st["character"] = engine.Session(char["pack"], user), cid
        st["today"], st["test"] = m.get("today"), m.get("test") is True
        st["hid"], st["started"] = secrets.token_hex(8), int(time.time())
        return {"reply": st["session"].open(), "explain": st["session"].can_explain(), "move_on": st["session"].pack.has("move_on_request"), "insight": st["session"].pack.has("insight"), "voice": voice.available(),
                "speak": tts.available(), "character": cid}
    if t == "resume":
        if st.get("session"):
            return {"error": "already started"}
        try:
            blob = str(m.get("blob") or "")
            ch = _char(resume.character(blob))           # the copy names its character; sealed into it (resume.py)
            if not ch or (m.get("character") and m.get("character") != ch[0]):
                raise resume.ResumeError("the saved conversation is with another character", "resume_bad")
            cid, char = ch
            user_key = _b64d(m.get("user_key")) or None
            state = resume.open_(blob, STATE["master"], char["sha"], user_key, user_id if user_key else None,
                                 character=cid)
            s = engine.Session.restore(char["pack"], state["session"])
        except resume.ResumeError as e:
            return _err(e)
        except (ValueError, KeyError, TypeError):
            return {"error": "the saved conversation couldn't be read", "code": "resume_bad"}
        st["session"], st["today"], st["character"], st["test"] = s, state.get("today"), cid, state.get("test") is True
        st["created"], st["hid"], st["started"] = state.get("created"), state.get("hid"), state.get("started")
        if s.user:
            st["user_id"], st["user_key"] = user_id, user_key
        # the visible conversation only (what the person was shown), so a reloaded page can show it again
        return {"ok": True, "turn": s.turn, "closed": s.closed, "explain": s.can_explain(), "move_on": s.pack.has("move_on_request"), "insight": s.pack.has("insight"), "voice": voice.available(),
                "speak": tts.available(), "character": cid,
                "log": [["me" if who == "User" else "ai", text] for _, who, text in s.convo]}
    if t == "keep_training":
        text = st.pop("training", None)
        if not text:
            return {"error": "nothing to keep"}
        side["training"] = text              # exactly what the page showed; the operator reads it
        return {"ok": True}
    s = st.get("session")
    if t == "share_redacted":                 # Share with details removed; the page shares it from the device
        if not (s or st.get("ended")):
            return {"error": "not started"}
        try:
            log = (s or st.get("ended")).share_redacted()
        except RuntimeError:
            return {"error": "couldn't remove the details this time; try again"}
        return {"log": log} if log else {"error": "nothing to share yet"}
    if not s:
        return {"error": "not started"}
    if s.closed and t in ("explain", "summary", "move_on", "insight"):        # "say": the session itself answers that it is closed
        return {"error": "this conversation was closed for misuse", "closed": True}
    if t in ("share_preview", "share"):
        if not st.get("test"):
            return {"error": "not in test mode"}
        if t == "share_preview":
            st["share"] = _shareable(st)
            return {"text": st["share"]["text"]}
        if not st.get("share"):
            return {"error": "nothing to send"}
        side["shared"] = st.pop("share")          # exactly what the page showed; the operator reads it
        return {"ok": True}
    if t == "say":
        if st.get("capped"):
            return CAPPED
        text = str(m.get("text", "")).strip()[:4000]
        if not text:
            return {"error": "empty"}
        s.spoken = m.get("speak") is True and tts.available()   # the character is told (a SPOKEN note)
        if s.spoken:                                          # Talk mode: the reply comes with its audio
            return tts.speak_stream(_say(s, text), lambda final: final.get("reply") or "", _voice(st), _budget(st))
        return _say(s, text)
    if t == "voice_token":
        return voice.token()
    if t == "speak":
        return _speak(st, s, str(m.get("text", "")))
    if t == "summary":
        text = s.summary()
        st.setdefault("said", set()).add(text)
        return {"reply": text, "explain": s.can_explain()}
    if t == "move_on":
        text = s.move_on()
        return {"reply": text, "explain": s.can_explain()} if text else {"error": "nothing to move on from yet"}
    if t == "insight":
        text = s.insight()
        return {"reply": text, "explain": s.can_explain()} if text else {"error": "nothing to look at yet"}
    if t == "explain":
        text = s.explain()
        st.setdefault("said", set()).add(text)
        return {"reply": text, "explain": s.can_explain()} if text else {"error": "nothing more to explain; say which step you don't follow"}
    if t == "save":                     # a mid-dialogue Save: the notebook gets this dialogue so far; it stays open
        if st.get("capped"):
            return CAPPED
        if not s.user:
            return {"error": "no notebook to save to"}
        out = {"saved": False}
        if not _save_notebook(st, s, stored, side, out):
            out["retry"] = True
        elif out["saved"]:
            side["history"] = _save_history(st, s, out, ending=False)
        return out
    if t == "end":
        out = {"page": None, "placeholder": None, "saved": False}
        for k, fn in (("page", s.takeaway), ("placeholder", s.placeholder)):
            try:
                out[k] = fn()
            except RuntimeError as e:
                out[k + "_error"] = str(e)
        if s.user and not _save_notebook(st, s, stored, side, out):
            out["retry"] = True             # the dialogue stays open: "end" can be sent again
            return out
        if out["saved"]:
            side["history"] = _save_history(st, s, out, ending=True)
        st["session"], st["training"], st["ended"] = None, out["placeholder"], s   # ended: kept for Share only
        return out
    return {"error": "unknown type"}


def _save_notebook(st, s, stored, side, out):
    """Adds the dialogue (what no earlier Save added) to the notebook, sealed for the host to store. False if it
    failed (out says why); the dialogue is unchanged, so it can be tried again. The notebook's key is the one the
    page sent at start (st["user_key"]); a per-account key would be handed in the same way."""
    today = date.fromisoformat(st["today"]) if st.get("today") else None
    try:
        latest = _latest_notebook(st, stored)
        if latest is not None:          # None: the notebook was erased meanwhile; nothing to bring back
            s.user = latest
            side["store"] = _seal(st["user_id"], st["user_key"], s.updated_user(today))
            out["saved"] = True
        return True
    except (RuntimeError, vault.VaultError) as e:
        out["experience_error"] = str(e)
        return False


def _voice(st):
    ch = _char(st.get("character"))
    return tts.voice_of(ch[1]["pack"].meta if ch else {})


def _budget(st):
    return st.setdefault("budget", tts.Budget())


def _speak(st, s, text):
    """One of the character's lines read aloud, whole: only something it said in this dialogue, so the voice can't
    be used to read anything else. The audio comes as records (server/tts.py), then {"ok"}."""
    if not tts.available():
        return {"error": "spoken replies are off"}
    said = {t for _, who, t in s.convo if who != "User"} | st.get("said", set())
    if not text.strip() or text not in said:
        return {"error": "only lines said in this conversation can be read aloud"}
    try:
        _budget(st).take(text)
        audio = tts.synthesize(text, _voice(st))
    except RuntimeError as e:
        return {"error": str(e), "code": "speak"}
    return iter([*tts.records(0, audio), {"ok": True}])


RESUMABLE = ("start", "resume", "say", "explain", "summary", "move_on", "save")   # save: the copy knows what was saved


def _resume_blob(st):
    """The latest sealed copy of the dialogue, for the browser to keep (server/resume.py)."""
    s = st.get("session")
    if not s:
        return None
    user_key = st.get("user_key") if s.user else None
    ch = _char(st.get("character"))
    if not ch:                                    # the character was taken off since this dialogue started
        return None
    return resume.seal({"session": s.snapshot(), "today": st.get("today"), "created": st.get("created"),
                        "hid": st.get("hid"), "started": st.get("started"), "test": st.get("test", False)}, STATE["master"], ch[1]["sha"], user_key,
                       st.get("user_id") if user_key else None, character=ch[0])


def msg(req):
    """Yields response lines: encrypted chunks, or one plaintext {"error"} before decryption."""
    if engine is None:
        yield {"error": "not_configured"}
        return
    sid, n = str(req.get("sid", "")), int(req.get("n", -1))
    if not 16 <= len(sid) <= 64:
        yield {"error": "bad sid"}
        return
    _expire()
    with lock:
        st = sessions.get(sid)
    if st is None:
        # A new channel gets a slot only once its first message decrypts: junk requests never hold one.
        if not req.get("pub"):
            yield {"error": "unknown session"}
            return
        try:
            aead = KEY.session_key(_b64d(req["pub"]), sid)
            inner = json.loads(channel.open_(aead, sid, "c2s", n, _b64d(req["iv"]), _b64d(req["ct"])))
        except Exception:
            yield {"error": "decrypt failed"}
            return
        with lock:
            if sid in sessions:
                yield {"error": "session id in use"}
                return
            if len(sessions) >= MAX_SESSIONS and not _make_room():
                yield {"error": "busy"}
                return
            st = sessions[sid] = {"aead": aead, "n": -1, "used": set(), "seen": time.time(), "lock": threading.Lock()}
            st["lock"].acquire()
    else:
        st["lock"].acquire()
        inner = None
    try:
        # Replay window: each number is accepted once, in any order within the last 64 (the page may send
        # a few messages at once, e.g. fetching a voice token while a reply streams).
        if n in st["used"] or n <= st["n"] - 64:
            yield {"error": "replay"}
            return
        if inner is None:
            try:
                inner = json.loads(channel.open_(st["aead"], sid, "c2s", n, _b64d(req["iv"]), _b64d(req["ct"])))
            except Exception:
                yield {"error": "decrypt failed"}
                return
        st["used"] = {u for u in st["used"] if u > max(st["n"], n) - 64} | {n}
        st["n"], st["seen"] = max(st["n"], n), time.time()

        def seal(k, obj):
            iv, ct = channel.seal(st["aead"], sid, "s2c", n, channel.pad(json.dumps(obj, ensure_ascii=False).encode()), k)
            return {"k": k, "iv": attestation.b64(iv), "ct": attestation.b64(ct)}
        side, k = {}, 0
        user_id = str(req.get("user_id") or "")
        st["capped"] = req.get("capped") is True
        # the host's copy of the history, sent only when the page asks (Save, End, viewing it); "" when there is none
        st["history_stored"], st["history_asked"] = req.get("history"), "history" in req
        try:
            out = handle_inner(st, inner, user_id, req.get("stored"), side)
            if isinstance(out, dict):
                out = iter([out])
            prev = next(out)
            for item in out:
                yield seal(k, prev)
                k, prev = k + 1, item
            final = prev
        except RuntimeError as e:
            final = {"error": f"model unavailable: {e}"}
        if inner.get("type") in RESUMABLE and "error" not in final:
            final["resume"] = _resume_blob(st)
        if inner.get("type") in COUNTED and "error" not in final:
            side["exchange"] = 1
        st["seen"], st["history_stored"] = time.time(), None
        side = {k: v for k, v in side.items() if v is not None}
        last = {**seal(k, {**final, "done": True}), **side}
        if inner.get("close") and not st.get("session"):     # a one-off request: its channel ends with it
            with lock:
                if sessions.get(sid) is st:
                    del sessions[sid]
        yield last
    finally:
        st["lock"].release()


OPS = {"configure": configure, "hello": hello, "msg": msg}


def serve_conn(conn):
    with conn:
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = conn.recv(65536)
            if not chunk:
                return
            buf += chunk
            if len(buf) > MAX_REQUEST:
                return
        try:
            req = json.loads(buf)
            out = OPS.get(req.get("op"), lambda r: {"error": "unknown op"})(req)
            for line in ([out] if isinstance(out, dict) else out):
                conn.sendall(json.dumps(line).encode() + b"\n")
        except Exception as e:      # never echo request contents
            try:
                conn.sendall(json.dumps({"error": f"bad request ({type(e).__name__})"}).encode() + b"\n")
            except OSError:
                pass


def main():
    if DEV:
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", PORT))
        print(f"[dev] enclave stand-in on 127.0.0.1:{PORT}. NOT an enclave; attestation is dev-signed.",
              file=sys.stderr)
    else:
        netutil.bring_up_loopback()
        netutil.route_providers_to_loopback()
        netutil.start_outbound_forwarders()
        srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
        srv.bind((socket.VMADDR_CID_ANY, PORT))
    srv.listen(128)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=serve_conn, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
