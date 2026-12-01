"""Spoken replies, made inside AWS by Amazon Polly and returned through the encrypted channel.

The enclave sends the reply's text to Polly (polly.ap-southeast-2.amazonaws.com, the only Polly address it can reach:
server/netutil.py), over TLS from inside the enclave, and passes the audio to the browser encrypted. No third party
hears the replies, and the host relays only ciphertext. The enclave has no IAM role: the host passes it the server's
temporary credentials (from its instance role) through `configure`, and refreshes them before they expire. Requests
are signed here with AWS Signature Version 4, in plain Python. Off until credentials arrive.

The voice is per character (the pack's meta "voice": {"provider": "polly", "id": "Kenneth", "engine": "generative"}).
"""
import base64
import datetime
import hashlib
import hmac
import json
import queue
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

REGION = "ap-southeast-2"                              # fixed in the image, like the proxy that reaches it
HOST = f"polly.{REGION}.amazonaws.com"
DEFAULT_VOICE = {"provider": "polly", "id": "Kenneth", "engine": "generative"}
PERSON_VOICE = {"provider": "polly", "id": "Kajal", "engine": "neural"}   # the person's lines, for the reel kit
ENGINES = ("generative", "neural", "standard")
MAX_CALL = 3000             # Polly's limit on billed characters per SynthesizeSpeech call
SESSION_CAP = 20000         # characters spoken per conversation (generative: about $30 per million, so about $0.60)
AUDIO_CHUNK = 48000         # raw bytes per record: its base64 fills the 64 KiB padding bucket (server/channel.py)
FIRST_MIN = 20              # in Talk mode, the first sentence is spoken alone once it is at least this long
NEXT_MIN = 25               # later sentences go to Polly one by one as they're written (shorter ones join the next)
STREAM_CHUNK = 8192         # in Talk mode, audio is passed on as Polly sends it, in pieces of at most this many bytes

_creds, _lock = {}, threading.Lock()
_urlopen = urllib.request.urlopen      # tests replace this
pool = ThreadPoolExecutor(8)


# ---------------------------------------------------------------- credentials, from the host

def set_credentials(c):
    """{"AccessKeyId", "SecretAccessKey", "Token", "Expiration"} as the instance metadata service gives them."""
    if not isinstance(c, dict) or not c.get("AccessKeyId") or not c.get("SecretAccessKey"):
        raise ValueError("aws_credentials needs AccessKeyId and SecretAccessKey")
    with _lock:
        _creds.clear()
        _creds.update({k: str(c.get(k) or "") for k in ("AccessKeyId", "SecretAccessKey", "Token", "Expiration")})


def _expiry(c):
    try:
        return datetime.datetime.fromisoformat(c["Expiration"].replace("Z", "+00:00")).timestamp()
    except (KeyError, ValueError):
        return float("inf")             # none given (a developer's own long-lived keys)


def available():
    with _lock:
        return bool(_creds) and _expiry(_creds) > time.time()


def voice_of(meta, key="voice", default=DEFAULT_VOICE):
    """The pack's voice (or, with key="person_voice", the voice for the person's own lines), or the default. Only
    Polly voices: anything else falls back to the default."""
    v = (meta or {}).get(key)
    if not isinstance(v, dict) or v.get("provider", "polly") != "polly":
        return dict(default)
    vid, eng = str(v.get("id", "")), str(v.get("engine", "generative"))
    if not re.fullmatch(r"[A-Z][a-zA-Z]{1,19}", vid) or eng not in ENGINES:
        return dict(default)
    return {"provider": "polly", "id": vid, "engine": eng}


# ---------------------------------------------------------------- Signature Version 4

def _hmac(key, msg):
    return hmac.new(key, msg.encode(), hashlib.sha256).digest()


def sign(method, host, path, query, headers, body, creds, region, service, now):
    """Returns the headers to send: `headers` plus host, x-amz-date, (x-amz-security-token) and Authorization.
    query: [(name, value)], already URI-encoded. now: a UTC datetime."""
    amz_date, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
    h = {**headers, "host": host, "x-amz-date": amz_date}
    if creds.get("Token"):
        h["x-amz-security-token"] = creds["Token"]
    canon = {k.lower(): " ".join(str(v).strip().split()) for k, v in h.items()}
    signed = ";".join(sorted(canon))
    request = "\n".join([method, path, "&".join(f"{k}={v}" for k, v in sorted(query)),
                         "".join(f"{k}:{canon[k]}\n" for k in sorted(canon)), signed, hashlib.sha256(body).hexdigest()])
    scope = f"{day}/{region}/{service}/aws4_request"
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(request.encode()).hexdigest()])
    key = _hmac(_hmac(_hmac(_hmac(("AWS4" + creds["SecretAccessKey"]).encode(), day), region), service), "aws4_request")
    sig = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    h["Authorization"] = f"AWS4-HMAC-SHA256 Credential={creds['AccessKeyId']}/{scope}, SignedHeaders={signed}, Signature={sig}"
    return h


# ---------------------------------------------------------------- Polly

def split(text, limit=MAX_CALL):
    """As few pieces as possible, each at most `limit` characters, cut at a paragraph, else a sentence, else a space."""
    text, out = text.strip(), []
    while len(text) > limit:
        head = text[:limit]
        cut = max(head.rfind("\n\n"), 0) or max((m.end() for m in re.finditer(r"[.!?…][\"')\]]*\s", head)), default=0) \
            or head.rfind(" ") + 1 or limit
        out.append(text[:cut].strip())
        text = text[cut:].strip()
    return out + ([text] if text else [])


def _open(text, voice):
    """Polly's response, open: its audio can be read as it is made."""
    with _lock:
        creds = dict(_creds)
    if not creds or _expiry(creds) <= time.time():
        raise RuntimeError("voice credentials missing or expired")
    body = json.dumps({"Engine": voice["engine"], "OutputFormat": "mp3", "Text": text, "TextType": "text",
                       "VoiceId": voice["id"]}).encode()
    headers = sign("POST", HOST, "/v1/speech", [], {"content-type": "application/json"}, body, creds, REGION, "polly",
                   datetime.datetime.now(datetime.timezone.utc))
    headers.pop("host")                 # urllib sends it
    req = urllib.request.Request(f"https://{HOST}/v1/speech", data=body, method="POST", headers=headers)
    try:
        return _urlopen(req, timeout=30)
    except urllib.error.HTTPError as e:     # Polly's own message (never holds the credentials)
        try:
            why = json.load(e).get("message", "")
        except Exception:
            why = ""
        raise RuntimeError(f"Polly {e.code}{': ' + str(why)[:120] if why else ''}")
    except (urllib.error.URLError, OSError) as e:
        raise RuntimeError(f"Polly unreachable ({type(e).__name__})")


def _pieces(text, voice):
    """The audio (MP3) for the text, in pieces as Polly sends them: one call, or as few as Polly's limit allows."""
    for p in split(text):
        r = _open(p, voice)
        try:
            with r:
                while True:
                    b = r.read1(STREAM_CHUNK) if hasattr(r, "read1") else r.read(STREAM_CHUNK)
                    if not b:
                        break
                    yield b
        except (urllib.error.URLError, OSError) as e:
            raise RuntimeError(f"Polly unreachable ({type(e).__name__})")


def synthesize(text, voice):
    """The audio (MP3) for the whole text."""
    return b"".join(_pieces(text, voice))


def records(seg, audio):
    """The audio as channel records: base64 chunks, each filling one padding bucket; the last marked "end"."""
    parts = [audio[i:i + AUDIO_CHUNK] for i in range(0, len(audio), AUDIO_CHUNK)] or [b""]
    for i, p in enumerate(parts):
        yield {"audio": base64.b64encode(p).decode(), "seg": seg, "end": i == len(parts) - 1}


class Budget:
    """Characters left to speak in one conversation."""
    def __init__(self):
        self.left = SESSION_CAP

    def take(self, text):
        if len(text) > self.left:
            raise RuntimeError("the spoken-reply limit for this conversation is reached")
        self.left -= len(text)


def first_sentence(text):
    """The first sentence once it is complete (followed by more text) and at least FIRST_MIN long, else None."""
    for m in re.finditer(r"[.!?…][\"')\]]*\s", text):
        if m.end() >= FIRST_MIN:
            return text[:m.end()].strip()
    return None


def speak_stream(deltas, final_text, voice, budget):
    """Talk mode: passes the reply's records through, and adds its audio as it is made. The first sentence goes to
    Polly as soon as it has streamed, and each later sentence as soon as it is written, so the next is ready before
    the last one ends. Each part's audio is passed on piece by piece as Polly sends it ({"audio", "seg", "end": False}
    ..., then {"audio": "", "seg", "end": True}), so the page can start playing before a part is whole.
    deltas: the reply's records ({"delta"} ..., then the final one); final_text(final) -> the text as sent.
    The reply is read on a thread of its own, so audio is never held back waiting for the model's next words."""
    out = queue.Queue()

    def speak(seg, text):
        try:
            for b in _pieces(text, voice):
                out.put({"audio": base64.b64encode(b).decode(), "seg": seg, "end": False})
            out.put({"audio": "", "seg": seg, "end": True})
        except RuntimeError as e:
            out.put({"speak_error": str(e)})
        except Exception as e:                       # anything else: the voice fails, the reply doesn't
            out.put({"speak_error": f"voice failed ({type(e).__name__})"})
        out.put(("spoken",))

    def start(seg, text):
        budget.take(text)
        pool.submit(speak, seg, text)

    def read():
        acc, said, failed, jobs, final = "", 0, False, 0, None   # said: how much of acc has gone to Polly

        def next_piece(text, start_at, min_len):
            """The next complete sentence(s) after start_at, at least min_len long, followed by more text; or None."""
            for m in re.finditer(r"[.!?…][\"')\]]*\s", text[start_at:]):
                if m.end() >= min_len:
                    return start_at + m.end()
            return None
        try:
            for rec in deltas:
                if "delta" not in rec:
                    final = rec
                    break
                out.put(rec)
                if failed:
                    continue
                acc += rec["delta"]
                while True:                          # each sentence goes to Polly the moment it's written
                    end = next_piece(acc, said, FIRST_MIN if jobs == 0 else NEXT_MIN)
                    if end is None:
                        break
                    try:
                        start(jobs, acc[said:end].strip())
                        jobs += 1
                        said = end
                    except RuntimeError as e:
                        failed = True
                        out.put({"speak_error": str(e)})
                        break
            text = final_text(final).strip() if final is not None else ""
            if text and not failed:
                prefix = acc[:said].strip()
                rest = text[len(prefix):].strip() if text.startswith(prefix) else ("" if jobs else text)
                if rest:
                    try:
                        start(jobs, rest)
                        jobs += 1
                    except RuntimeError as e:
                        out.put({"speak_error": str(e)})
            out.put(("read", final, jobs, None))
        except BaseException as e:                   # the reply itself failed: raised to the caller, as without voice
            out.put(("read", None, jobs, e))

    threading.Thread(target=read, daemon=True).start()
    final, jobs, spoken, done = None, None, 0, False
    while not done or spoken < jobs:
        item = out.get()
        if isinstance(item, dict):
            yield item
        elif item[0] == "spoken":
            spoken += 1
        else:
            _, final, jobs, err = item
            done = True
            if err is not None:
                raise err
    if final is not None:
        yield final
