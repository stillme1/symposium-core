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
  msg        {sid, n, iv, ct, [pub], [user_id], [stored], [history_index], [history_chat], [history_chats]}
             -> one end-to-end encrypted message. The host attaches `stored`: the user's sealed notebook, which it
             can't open, and, when the page asks, the sealed chat history (below). `user_id`
             is derived in the browser from the name and passphrase (web/crypto.js).
             The reply comes back as encrypted chunks, one per line, numbered k = 0, 1, ...; the
             last has "done": true and may carry, OUTSIDE the encryption, `store` (a sealed blob to
             save), `history` (a chat's sealed record and the sealed index, to store), `delete_history` (erase
             the stored history), `delete_user` (erase everything for that user), `training` (a text the user
             chose to give for training, exactly as they saw it: the operator reads it) or `shared` (a
             conversation the user chose to send to the builder, in test mode: the operator reads it).
             Every encrypted record is padded to a fixed size bucket (channel.pad), so its length tells little.
Inside an encrypted msg, the browser sends JSON:
  {"type": "start", "character": id, "memory": bool, "user_key": b64, "create": bool, "today": "YYYY-MM-DD",
   ["test": true], ["piece": text]}
             piece: a published piece the person chose to argue with (the reader page); the dialogue opens from it.
             character: which pack runs the dialogue (unknown ids are refused). A notebook belongs to one
             character: it is stamped with the character's id when created and opens only for it. The page
             also derives a separate notebook id per character (web/crypto.js), so they are stored apart.
             test: the page is in test mode (?test=1), where the person may send the conversation to the builder.
  {"type": "say", "text": "...", ["speak": true]}   with speak (Talk mode), the reply's audio comes in the same
             stream: records {"audio": b64, "seg", "end"}, the first sentence as soon as it is written (server/tts.py)
  {"type": "speak", "text": "..."}   one of the character's replies, read aloud whole: audio records, then {"ok"}
  {"type": "piece", "kind": "dialogue"|"argued"}   Share the dialogue with details removed, as said or as "the best
                  argument version" -> {"piece" (lines "Me: ..." / "AI: ..."), "kind", "final": true}
  {"type": "piece", "kind": "story"|"essay"}   Share as a story or an essay: chunks {"stage"} as it goes (drafting,
                  reviewing, rebuilding), then {"piece", "kind"}: written around a spine, examined by the writer, rebuilt
  {"type": "piece_opinion", "kind", "text"}   the person's opinion of that draft -> the final {"piece"} (once)
  {"type": "piece_publish", "kind"}   the piece of that kind as last shown, made public: -> {"published": {"id", "token"}}; outside the
                  encryption, `publish` (id, sha256 of the token, kind, character, text) for the host to keep at a
                  public address. The token, kept by the page, lets the person take it down (host: /api/piece-delete)
  {"type": "share_redacted"} (the dialogue with details removed)   {"type": "summary"}   {"type": "explain"}   {"type": "move_on"} ("Step back" on the page)   {"type": "insight"}   {"type": "end"} ("training": false: no training text written)
  {"type": "save"}   a notebook dialogue: add it so far to the notebook (sealed for the host), and carry on
             "say" and "save" are exchanges: their last chunk carries "exchange": 1 outside the encryption, for the
             host to count (accounts); when the host sends "capped": true, "say" is refused (code "cap"); "save" still
             works, uncounted, so leaving a chat at the limit loses nothing
  {"type": "training_offer"}      the training text for this dialogue so far ({"placeholder": {"text", "exchanges"} | null}),
                                  shown by the page every 50 exchanges (signed in, unless they said never)
  {"type": "keep_training"}       after "end" or "training_offer": release the training text it showed, once
  {"type": "share_preview"}       test mode only: the exact text "share" would send (the visible conversation)
  {"type": "share"}               test mode only: release that text, exactly as previewed
  {"type": "resume", "blob": "...", ["user_key": b64]}   continue a dialogue after a restart (server/resume.py);
             every reply that changes the dialogue carries "resume": the latest sealed copy, for the browser to keep
  {"type": "adopt", "blob": "...", "user_key": b64, ["create": true, "share_diary", "history", "today"]}   a guest's
             chat (its sealed copy, made without a notebook) carried into the account at sign-in: it continues as a
             notebook dialogue with a new chat id, written to the chat history at once; the notebook gets it at the
             next save or end. Refused for a copy that already keeps a notebook.
  {"type": "experience_view", "user_key": b64}      (each experience_* op carries "character", as for start)
  {"type": "experience_delete", "user_key": b64, "kind": "diary"|"relationship", "entry": id}
  {"type": "experience_settings", "user_key": b64, "share_diary": bool}
  {"type": "experience_delete_all", "user_key": b64}
  Chat history (signed in; see "chat history" below): start may carry "history": "host"|"device" (where this
  dialogue's sealed record and index go) and "continue": <chat id> (a past chat seeds the dialogue: its record comes
  from the host as history_chat, or from the page as "chat_blob"). In device mode the page sends its sealed "index"
  with say, move_on, save and end, and gets {"history_put": {chat, blob, index}} back to keep. Share drafts (piece,
  piece_opinion, piece_publish) are kept in the chat's record too, and a continued chat gives them back as "pieces".
  {"type": "history_list", "user_key": b64, ["index": blob]}   the chats, newest first
  {"type": "history_get", "user_key": b64, "chats": [id], ["blobs": {id: blob}]}   their logs (Download as text)
  {"type": "history_rename" | "history_delete", "user_key": b64, "chat": id, ["title": text], ["index": blob]}
                                                    a new index ({index} back to the page, or to the host)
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
CAPPED = {"error": "this month's fair use is used up", "code": "cap"}   # the host says so (accounts: the plan's monthly limit)
GUEST_CAPPED = {"error": "sign in to keep going", "code": "signin"}     # a guest's few exchanges are used
# Accounts never expire (owner): when the trial is over and there's no subscription, the host sends "lapsed" and every
# new exchange (any op that calls a model) is refused; reading, continuing to read, downloading and deleting still work.
LAPSED = {"error": "your free week is over: subscribe to keep talking", "code": "paywall"}
LAPSED_OPS = ("say", "explain", "summary", "move_on", "insight", "piece_opinion")
PIECES_CAPPED = {"error": "you've written this month's reflections", "code": "piece_cap"}
PIECE_SHORT = {"error": "a reflection needs a longer conversation: keep talking a while first", "code": "piece_short"}
PIECE_MIN = 10                                             # the person's turns before a reflection (owner, 2026-12-09)
PIECE_KINDS = ("dialogue", "argued", "story", "essay")      # drafts kept in a chat's sealed record
COUNTED = ("say", "save", "piece", "piece_opinion")
GUEST_WALL_OPS = ("explain", "summary", "move_on", "insight", "speak", "voice_token", "training_offer")   # model or voice calls a guest past the limit can't make ("end" still sums up)       # exchanges: marked outside the encryption on the last chunk, for the host to count


def _capped(st):
    return GUEST_CAPPED if st.get("guest_capped") else CAPPED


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
# One sealed record per chat, and a sealed index of them (title, dates), per notebook id (so per user and character),
# sealed like the notebook (master key + the user's key) and padded to size buckets. Both are written after every
# exchange that changes the chat (HISTORY_OPS), so a chat is in the list as soon as it starts and survives a closed
# tab. Where they're kept, the page says at start (the person's setting, kept in the sealed notebook): "host" (the
# host stores history/<notebook id>/<chat id>.json and .../index.json; it sends the current index with each message
# the page marks, and a chat's record when the page continues it) or "device" (the page sends its own sealed index
# inside the encryption and keeps what comes back in the browser; the host keeps nothing). Without a mode (no
# accounts, or no notebook), nothing is kept.
# history_rename and history_delete change the index (and drop a chat's record): a title the person gave stays
# ("named") however the chat goes on.
HISTORY_MODES = ("host", "device")
HISTORY_OPS = ("say", "move_on", "save", "end")
CHAT_ID = re.compile(r"^[0-9a-f]{16}$")


def _hist_id(user_id, part):
    return f"history|{user_id}|{part}"


TITLE_AT = (3, 10)                          # the person's turns after which a chat gets a generated title (run_title)


def _title(text):
    line = re.sub(r"[*#_`]+", "", (text or "").strip().split("\n")[0]).strip()
    return line if len(line) <= 60 else line[:57].rsplit(" ", 1)[0] + "…"


def _open_index(blob, user_key, user_id, cid):
    """The chats in a sealed index ([] for none). VaultError if it isn't this notebook's."""
    if not blob:
        return []
    h = vault.open_(blob, STATE["master"], user_key, _hist_id(user_id, "index"))
    if h.get("character") != cid:
        raise vault.VaultError("that history belongs to another notebook")
    return h.get("chats", [])


def _open_chat(blob, user_key, user_id, cid, chat):
    if not blob or not CHAT_ID.match(chat or ""):
        raise vault.VaultError("that chat wasn't found")
    rec = vault.open_(blob, STATE["master"], user_key, _hist_id(user_id, chat))
    if rec.get("character") != cid:
        raise vault.VaultError("that chat belongs to another notebook")
    return rec


def _history_op(st, m, user_id, side):
    """history_list: the chats, newest first. history_get: some chats' logs (Download as text). history_rename
    {chat, title}, history_delete {chat}: a new index (the page keeps it, or the host, which also erases the chat's
    record). The key opens them, or nothing: a wrong key is another notebook id, with no history."""
    ch = _char(m.get("character"))
    if not ch:
        return UNKNOWN
    if len(user_id) != 64:
        return {"error": "missing user id"}
    key, device = _b64d(m.get("user_key")), "index" in m
    if m.get("type") == "history_list":
        chats = _open_index(m.get("index") if device else st.get("hist_index"), key, user_id, ch[0])
        return {"chats": sorted(chats[::-1], key=lambda c: c.get("updated") or 0, reverse=True)}   # the index ends with the latest
    if m.get("type") in ("history_rename", "history_delete"):
        chat, title = str(m.get("chat") or ""), str(m.get("title") or "").strip()[:80]
        old = m.get("index") if device else st.get("hist_index")
        if not CHAT_ID.match(chat) or old is None or (m["type"] == "history_rename" and not title):
            return {"error": "bad request"}
        chats = _open_index(old, key, user_id, ch[0])
        if m["type"] == "history_rename":
            if not any(c.get("id") == chat for c in chats):
                return {"error": "that chat wasn't found"}
            chats = [{**c, "title": title, "named": True} if c.get("id") == chat else c for c in chats]
        else:
            chats = [c for c in chats if c.get("id") != chat]
        index = vault.seal({"character": ch[0], "chats": chats}, STATE["master"], key, _hist_id(user_id, "index"), pad=True)
        if device:
            return {"ok": True, "index": index}
        side["history"] = {"user_id": user_id, "index": index, "drop": chat if m["type"] == "history_delete" else None}
        return {"ok": True}
    blobs = m.get("blobs") if isinstance(m.get("blobs"), dict) else st.get("hist_chats") or {}
    out = []
    for chat in [str(c) for c in (m.get("chats") or [])[:50]]:
        rec = _open_chat(blobs.get(chat), key, user_id, ch[0], chat)
        out.append({"id": chat, "title": rec.get("title"), "date": rec.get("date"), "log": rec.get("log", [])})
    return {"chats": out}


def _put_history(st, m, final, side):
    """After an exchange: this chat's record and the index, sealed; to the host (side) or to the page (final)."""
    mode, s = st.get("history"), st.get("session") or st.get("ended")
    if mode not in HISTORY_MODES or not s or not st.get("user_key") or not any(w == "User" for _, w, _ in s.convo):
        return
    old = m.get("index") if mode == "device" else st.get("hist_index")
    if old is None:                          # the host didn't send the index: replacing it would lose the rest
        final["history_error"] = "the stored history wasn't sent"
        return
    uid, key, chat, cid = st["user_id"], st["user_key"], st["hid"], st["character"]
    try:
        chats = _open_index(old, key, uid, cid)
    except vault.VaultError as e:            # never overwrite an index that couldn't be read
        final["history_error"] = str(e)
        return
    prev = next((c for c in chats if c.get("id") == chat), {})
    log = [["me" if who == "User" else "ai", text] for _, who, text in s.convo]
    named = prev.get("named") is True       # a title the person gave stays
    n = sum(w == "me" for w, _ in log)
    if not named and n in TITLE_AT and st.get("titled_at") != n:      # a short generated title, once the topic shows
        st["titled_at"] = n
        def name_it(s=s, convo=list(s.convo)):
            from engine import session as session_mod
            t = _title(session_mod.run_title(s.pack, convo))
            if t:
                st["auto_title"] = t
        threading.Thread(target=name_it, daemon=True).start()
    entry = {"id": chat, "title": prev["title"] if named else st.get("title") or st.get("auto_title") or prev.get("title") or _title(next(t for w, t in log if w == "me")),
             "date": prev.get("date") or st.get("today"), "started": st.get("started"), "updated": int(time.time()),
             "n": sum(w == "me" for w, _ in log), **({"named": True} if named else {})}
    rec = {"chat": chat,
           "blob": vault.seal({"character": cid, "title": entry["title"], "date": entry["date"], "log": log,
                               **({"pieces": st["pieces"]} if st.get("pieces") else {})},
                              STATE["master"], key, _hist_id(uid, chat), pad=True),
           "index": vault.seal({"character": cid, "chats": [c for c in chats if c.get("id") != chat] + [entry]},
                               STATE["master"], key, _hist_id(uid, "index"), pad=True)}
    if mode == "device":
        final["history_put"] = rec
    else:
        side["history"] = {"user_id": uid, **rec}


def _experience_op(st, m, user_id, stored, side):
    from engine import experience as X
    t = m.get("type")
    ch = _char(m.get("character"))
    if not ch:
        return UNKNOWN
    if t in ("experience_delete_all", "experience_settings") and not stored:
        # no notebook yet, but maybe chats kept before its first save: the key that opens their index may erase them
        _open_index(m.get("index") if "index" in m else st.get("hist_index"), _b64d(m.get("user_key")), user_id, ch[0])
        if t == "experience_delete_all":
            side["delete_user"] = user_id
        elif m.get("history") == "device":
            side["delete_history"] = user_id
        return {"ok": True}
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
           "closed": last.get("closed", False), "reflection_ready": bool(getattr(s, "reflection_ready", False))}


def _piece(st, s, t, m, side):
    """Share as a story or an essay (engine piece_*): a draft examined and rebuilt, the person's opinion, then
    final; published only as shown, only when they press Publish."""
    if not s:
        return {"error": "not started"}
    if s.closed:
        return {"error": "this conversation was closed for misuse", "closed": True}
    if t == "piece" and m.get("kind") in ("dialogue", "argued"):     # the dialogue, as said or argued; details removed
        if st.get("capped"):
            return _capped(st)
        # As said: the conversation literally, as it happened. Best argument: their turns at their strongest, details
        # kept. Only a story or an essay takes the details out (they're the abstract, shareable forms).
        log = ([["me" if w == "User" else "ai", t] for _, w, t in s.convo] if s.user_messages() else None) \
            if m["kind"] == "dialogue" else s.share_argued()
        if not log:
            return {"error": "nothing to share yet"}
        text = "\n\n".join(("Me: " if w == "me" else "AI: ") + re.sub(r"\n\s*\n+", "\n", t.strip()) for w, t in log)
        from engine import session as session_mod
        title = _title(session_mod.run_title(s.pack, list(s.convo)))
        if title:                                 # the piece's title, and the chat's from now on (unless they named it)
            text = f"# {title}\n\n{text}"
            st["title"], st["shared_title"] = title, True
        st.setdefault("pieces", {})[m["kind"]] = {"kind": m["kind"], "spine": "", "text": text, "final": True}
        return {"piece": text, "kind": m["kind"], "final": True}
    if t == "piece":
        kind = m.get("kind")
        if not s.can_write(kind):
            return {"error": "this character can't write that"}
        if st.get("capped"):
            return _capped(st)
        if st.get("pieces_capped"):
            return PIECES_CAPPED
        if len(s.user_messages()) < PIECE_MIN:
            return PIECE_SHORT

        def steps():
            yield {"stage": "drafting"}
            draft = s.piece_draft(kind)
            yield {"stage": "reviewing"}
            review = s.piece_review(kind, draft)
            yield {"stage": "rebuilding"}
            text = s.piece_rebuild(kind, draft, review)
            hook = s.piece_hook(text) if kind == "essay" else ""
            st.setdefault("pieces", {})[kind] = {"kind": kind, "spine": draft["spine"], "text": text, "final": False, "hook": hook}
            st["wrote_piece"] = True                  # counted by the host (its monthly limit), outside the encryption
            yield {"piece": text, "kind": kind, "hook": hook}
        return steps()
    p = (st.get("pieces") or {}).get(m.get("kind"))
    if not p:
        return {"error": "nothing written yet"}
    if t == "piece_opinion":
        text = str(m.get("text", "")).strip()[:4000]
        if p["final"] or p.get("published") or not text:
            return {"error": "already final" if p["final"] else "empty"}
        if st.get("capped"):
            return _capped(st)
        p["text"], p["final"] = s.piece_opinion(p["kind"], p, text), True
        p["hook"] = s.piece_hook(p["text"]) if p["kind"] == "essay" else ""
        return {"piece": p["text"], "kind": p["kind"], "final": True, "hook": p["hook"]}
    if not p.get("published"):
        token = secrets.token_urlsafe(24)
        p["published"] = {"id": secrets.token_urlsafe(16), "token": token}
        side["publish"] = {"id": p["published"]["id"], "token_sha256": hashlib.sha256(token.encode()).hexdigest(),
                              "kind": p["kind"], "character": st.get("character") or "", "text": p["text"],
                           "hook": p.get("hook") or ""}
    return {"published": p["published"]}


def _shareable(st):
    """Test mode: the visible conversation, as the person saw it, for them to send to the builder."""
    s, name = st["session"], st["session"].name
    return {"character": st["character"], "turns": s.turn,
            "text": "\n\n".join(f"{'Me' if who == 'User' else name}: {text}" for _, who, text in s.convo)}


def handle_inner(st, m, user_id, stored, side):
    t = m.get("type")
    if st.get("lapsed") and (t in LAPSED_OPS or (t == "start" and not m.get("continue"))
                             or (t == "piece" and m.get("kind") in ("story", "essay"))):
        return LAPSED
    if st.get("guest_capped") and (t in GUEST_WALL_OPS or (t == "start" and not m.get("continue"))):
        return GUEST_CAPPED
    if t and t.startswith(("experience_", "history_")):
        try:
            return (_history_op(st, m, user_id, side) if t.startswith("history_") else _experience_op(st, m, user_id, stored, side))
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
            st["history"] = m.get("history") if m.get("history") in HISTORY_MODES else None
        s = engine.Session(char["pack"], user)
        st["today"], st["test"] = m.get("today"), m.get("test") is True
        st["hid"], st["started"] = secrets.token_hex(8), int(time.time())
        st.pop("auto_title", None); st.pop("titled_at", None)
        if m.get("continue"):                 # a past chat, continued: its sealed record seeds the dialogue
            if not user:
                return {"error": "only a notebook's chats can be continued"}
            try:
                rec = _open_chat(m.get("chat_blob") if "chat_blob" in m else st.get("hist_chat"), st["user_key"],
                                 user_id, cid, str(m["continue"]))
                log = rec.get("log") or []
                if not log or log[0][0] != "ai" or len(log) % 2 == 0 or any(
                        (a[0], b[0]) != ("me", "ai") for a, b in zip(log[1::2], log[2::2])):
                    raise vault.VaultError("that chat couldn't be continued")
            except (vault.VaultError, TypeError, IndexError, AttributeError) as e:
                return _err(e)
            s.load(log[0][1], [[a[1], b[1]] for a, b in zip(log[1::2], log[2::2])])
            s.saved_upto = [len(s.exchanges()), 0]   # the notebook already has what was said before
            st["hid"], st["title"], st["session"], st["character"] = str(m["continue"]), rec.get("title"), s, cid
            st["pieces"] = {k: p for k, p in (rec.get("pieces") or {}).items()
                            if isinstance(p, dict) and k in PIECE_KINDS and isinstance(p.get("text"), str)}
            return {"reply": None, "log": log, "explain": s.can_explain(), "move_on": s.pack.has("move_on_request"),
                    "insight": s.pack.has("insight"), "voice": voice.available(), "speak": tts.available(),
                    "character": cid, "chat": st["hid"],
                    "pieces": {k: {"text": p["text"], "final": p.get("final") is True, "published": p.get("published")}
                               for k, p in st["pieces"].items()}}
        st["session"], st["character"] = s, cid
        # a chat with nothing to remember yet opens on the pack's fixed line, at once; a notebook's is written
        fixed = char["pack"].meta.get("opening") if (not user or st.get("created")) else None
        return {"reply": s.open(m.get("piece"), fixed if isinstance(fixed, str) else None), "chat": st["hid"] if st.get("history") else None, "explain": st["session"].can_explain(), "move_on": st["session"].pack.has("move_on_request"), "insight": st["session"].pack.has("insight"), "voice": voice.available(),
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
        st["history"], st["title"] = state.get("history"), state.get("title")
        if s.user:
            st["user_id"], st["user_key"] = user_id, user_key
        # the visible conversation only (what the person was shown), so a reloaded page can show it again
        return {"ok": True, "turn": s.turn, "closed": s.closed, "explain": s.can_explain(), "move_on": s.pack.has("move_on_request"), "insight": s.pack.has("insight"), "voice": voice.available(),
                "speak": tts.available(), "character": cid,
                "log": [["me" if who == "User" else "ai", text] for _, who, text in s.convo]}
    if t == "adopt":
        return _adopt(st, m, user_id, stored)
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
    if t in ("piece", "piece_opinion", "piece_publish"):
        return _piece(st, s or st.get("ended"), t, m, side)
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
            return _capped(st)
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
    if t == "training_offer":           # the training ask (the page asks every 50 exchanges): this dialogue so far
        try:
            p = s.placeholder()
        except RuntimeError as e:
            return {"error": str(e)}
        st["training"] = p
        return {"placeholder": p}
    if t == "save":                     # a mid-dialogue Save: the notebook gets this dialogue so far; it stays open
        if not s.user:                  # (allowed at the weekly limit too: leaving a chat saves it, and nothing is lost)
            return {"error": "no notebook to save to"}
        out = {"saved": False}
        if not _save_notebook(st, s, stored, side, out):
            out["retry"] = True
        return out
    if t == "end":
        out = {"page": None, "placeholder": None, "saved": False}
        # the training ask is off on the page (its text is written for the builder, not the person): not written
        for k, fn in (("page", s.takeaway),) + ((("placeholder", s.placeholder),) if m.get("training") is not False else ()):
            try:
                out[k] = fn()
            except RuntimeError as e:
                out[k + "_error"] = str(e)
        if s.user and not _save_notebook(st, s, stored, side, out):
            out["retry"] = True             # the dialogue stays open: "end" can be sent again
            return out
        if out["page"] and not st.get("shared_title"):   # a shared dialogue's title stays
            st["title"] = _title(out["page"])     # the chat's title from now on: the first line of where it ended
        st["session"], st["training"], st["ended"] = None, out["placeholder"], s   # ended: kept for Share only
        return out
    return {"error": "unknown type"}


def _adopt(st, m, user_id, stored):
    """A guest's chat, carried into the account (owner's decision, 2026-12-15): the copy the guest's browser kept
    (sealed under the master key alone, as any dialogue without a notebook) is opened, and the dialogue goes on with
    the account's notebook and chat history. Nothing is sent to a model; the notebook learns from it at the next
    save or end, like any other dialogue."""
    if st.get("session"):
        return {"error": "already started"}
    try:
        blob = str(m.get("blob") or "")
        ch = _char(resume.character(blob))
        if not ch or (m.get("character") and m.get("character") != ch[0]):
            raise resume.ResumeError("the saved conversation is with another character", "resume_bad")
        cid, char = ch
        state = resume.open_(blob, STATE["master"], char["sha"], None, None, character=cid)
        s = engine.Session.restore(char["pack"], state["session"])
    except resume.ResumeError as e:
        return _err(e)
    except (ValueError, KeyError, TypeError):
        return {"error": "the saved conversation couldn't be read", "code": "resume_bad"}
    if s.user is not None:
        return {"error": "only a chat without a notebook can be carried over", "code": "resume_bad"}
    if not user_id or len(user_id) != 64:
        return {"error": "missing user id"}
    history = m.get("history") if m.get("history") in HISTORY_MODES else None
    try:
        if m.get("create"):
            if stored:
                return {"error": "a notebook already exists here: open it instead", "code": "exists"}
            user, st["user_key"] = _new_user(cid), _b64d(m.get("user_key"))
            user["settings"]["share_diary"] = bool(m.get("share_diary", True))
            user["settings"]["history"] = history or "host"
            st["created"] = True
        else:
            user, st["user_key"] = _open_user(m, user_id, stored, cid)
            st["created"] = False
    except vault.VaultError as e:
        return _err(e)
    s.user = user
    s.context = engine.composer.experience_text(char["pack"], user)
    st["session"], st["character"], st["user_id"], st["history"] = s, cid, user_id, history
    st["today"], st["test"] = m.get("today") or state.get("today"), state.get("test") is True
    st["hid"], st["started"], st["title"] = secrets.token_hex(8), state.get("started") or int(time.time()), None
    st.pop("auto_title", None); st.pop("titled_at", None)
    return {"ok": True, "turn": s.turn, "closed": s.closed, "chat": st["hid"] if history else None,
            "explain": s.can_explain(), "move_on": s.pack.has("move_on_request"), "insight": s.pack.has("insight"),
            "voice": voice.available(), "speak": tts.available(), "character": cid,
            "log": [["me" if who == "User" else "ai", text] for _, who, text in s.convo]}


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


RESUMABLE = ("start", "resume", "adopt", "say", "explain", "summary", "move_on", "save")   # save: the copy knows what was saved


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
                        "hid": st.get("hid"), "started": st.get("started"), "history": st.get("history"), "title": st.get("title"), "test": st.get("test", False)}, STATE["master"], ch[1]["sha"], user_key,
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
        st["capped"], st["lapsed"] = req.get("capped") is True or req.get("guest_capped") is True, req.get("lapsed") is True
        st["guest_capped"] = req.get("guest_capped") is True
        st["pieces_capped"] = req.get("pieces_capped") is True        # the host's monthly limit on stories and essays
        # the host's sealed history, sent only when the page asks: the index ("" for none), a chat it continues, or
        # chats it reads (history_get)
        st["hist_index"], st["hist_chat"], st["hist_chats"] = (req.get("history_index"), req.get("history_chat"),
                                                              req.get("history_chats"))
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
        if inner.get("type") in COUNTED and "error" not in final and not (inner.get("type") == "save" and st.get("capped")):
            side["exchange"] = 1
        if st.pop("wrote_piece", None) and "error" not in final:
            side["piece_written"] = 1
        drafted = inner.get("type") in ("piece", "piece_opinion", "piece_publish")   # kept in the chat's record (and a dialogue renames it)
        if (inner.get("type") in HISTORY_OPS + ("adopt",) or drafted) and "error" not in final and not final.get("retry"):
            _put_history(st, inner, final, side)
        st["seen"], st["hist_index"], st["hist_chat"], st["hist_chats"] = time.time(), None, None, None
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
