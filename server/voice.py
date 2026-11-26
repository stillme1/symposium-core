"""Voice through Deepgram, without the Deepgram key ever leaving the enclave.

The enclave mints a short-lived token; the browser uses it to talk to Deepgram directly: streaming speech-to-text
over a WebSocket while the person speaks, and text-to-speech for a reply. Audio never passes through our servers;
Deepgram processes it, the way the model provider processes text. Off unless DEEPGRAM_API_KEY is set.
"""
import json
import os
import urllib.error
import urllib.request

GRANT = "https://api.deepgram.com/v1/auth/grant"
TTL = 300          # seconds the browser may use one token (it only has to be valid when each request starts)


def available():
    return bool(os.getenv("DEEPGRAM_API_KEY"))


def token():
    """{"token": jwt, "ttl": seconds}, or {"error": ...}."""
    if not available():
        return {"error": "voice is off"}
    req = urllib.request.Request(GRANT, data=json.dumps({"ttl_seconds": TTL}).encode(), method="POST", headers={
        "Authorization": "Token " + os.environ["DEEPGRAM_API_KEY"], "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            data = json.load(r)
        return {"token": data["access_token"], "ttl": int(data.get("expires_in", TTL))}
    except urllib.error.HTTPError as e:  # Deepgram's own message says what's wrong (role, key, plan); it never holds the key
        try:
            body = json.load(e)
            why = body.get("err_msg") or body.get("message") or body.get("err_code") or ""
        except Exception:
            why = ""
        return {"error": f"voice unavailable (Deepgram {e.code}{': ' + str(why)[:120] if why else ''})"}
    except Exception as e:
        return {"error": f"voice unavailable ({type(e).__name__})"}
