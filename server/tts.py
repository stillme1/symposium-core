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
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

REGION = "ap-southeast-2"                              # fixed in the image, like the proxy that reaches it
HOST = f"polly.{REGION}.amazonaws.com"
DEFAULT_VOICE = {"provider": "polly", "id": "Kenneth", "engine": "generative"}
ENGINES = ("generative", "neural", "standard")
MAX_CALL = 3000             # Polly's limit on billed characters per SynthesizeSpeech call
SESSION_CAP = 20000         # characters spoken per conversation (generative: about $30 per million, so about $0.60)
AUDIO_CHUNK = 48000         # raw bytes per record: its base64 fills the 64 KiB padding bucket (server/channel.py)
FIRST_MIN = 20              # in Talk mode, the first sentence is spoken alone once it is at least this long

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


def voice_of(meta):
    """The pack's voice, or the default. Only Polly voices: anything else falls back to the default."""
    v = (meta or {}).get("voice")
    if not isinstance(v, dict) or v.get("provider", "polly") != "polly":
        return dict(DEFAULT_VOICE)
    vid, eng = str(v.get("id", "")), str(v.get("engine", "generative"))
    if not re.fullmatch(r"[A-Z][a-zA-Z]{1,19}", vid) or eng not in ENGINES:
        return dict(DEFAULT_VOICE)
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


def _call(text, voice):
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
        with _urlopen(req, timeout=30) as r:
            return r.read()
    except urllib.error.HTTPError as e:     # Polly's own message (never holds the credentials)
        try:
            why = json.load(e).get("message", "")
        except Exception:
            why = ""
        raise RuntimeError(f"Polly {e.code}{': ' + str(why)[:120] if why else ''}")
    except (urllib.error.URLError, OSError) as e:
        raise RuntimeError(f"Polly unreachable ({type(e).__name__})")


def synthesize(text, voice):
    """The audio (MP3) for the whole text: one call, or as few as Polly's limit allows, joined."""
    return b"".join(_call(p, voice) for p in split(text))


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
    """Talk mode: passes the reply's records through, and adds its audio. The first sentence is sent to Polly as soon
    as it has streamed, and the rest of the reply as one second call once the reply is complete, so the voice joins
    once. deltas: the reply's records ({"delta"} ..., then the final one); final_text(final) -> the text as sent."""
    acc, first, fut = "", None, None

    def start(text):
        budget.take(text)
        return pool.submit(synthesize, text, voice)

    def drain(f, seg, wait):
        if f is None or not (wait or f.done()):
            return [], f
        try:
            return list(records(seg, f.result())), None
        except RuntimeError as e:
            return [{"speak_error": str(e)}], None

    sent0, final, failed = False, None, False
    for rec in deltas:
        if "delta" not in rec:
            final = rec
            break
        yield rec
        if first is None and not failed:
            acc += rec["delta"]
            first = first_sentence(acc)
            if first:
                try:
                    fut = start(first)
                except RuntimeError as e:
                    failed = True
                    yield {"speak_error": str(e)}
        if not sent0 and fut is not None:
            out, fut = drain(fut, 0, False)
            if out:
                sent0 = True
                yield from out
    if final is None:
        return
    text = final_text(final).strip()
    rest_fut = None
    if text and not failed:
        rest = text[len(first):].strip() if first and text.startswith(first) else text
        try:
            if rest:
                rest_fut = start(rest)
        except RuntimeError as e:
            yield {"speak_error": str(e)}
    if fut is not None:
        out, _ = drain(fut, 0, True)
        yield from out
    if rest_fut is not None:
        out, _ = drain(rest_fut, 1 if first else 0, True)
        yield from out
    yield final
