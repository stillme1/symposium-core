"""The model API: Anthropic only. Every role (persona, safety, reader, critic, ...) names its Claude
model id, e.g. claude-sonnet-5-5 (an optional "anthropic:" prefix is accepted and stripped).
Key: ANTHROPIC_API_KEY. No SDK: plain HTTPS, so the enclave image stays small and auditable.
"""
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

def _load_dotenv():
    """Reads KEY=VALUE lines from .env next to this file. Real environment variables win."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
    if not os.path.exists(path):
        return
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            k, v = k.strip().removeprefix("export ").strip(), v.strip().strip('"').strip("'")
            os.environ.setdefault(k, v)


_load_dotenv()

RETRIES = 4
RETRY_CODES = (429, 500, 502, 503, 529)
TIMEOUT = int(os.getenv("LLM_TIMEOUT", "30"))     # seconds per attempt
KEY_NAME = "ANTHROPIC_API_KEY"

# $ per million tokens (input, output), matched by substring of the model name. Unknown models
# count as $0, so spend is under-reported for them. Cache write = 1.25x input, read = 0.1x.
PRICES = {"fable": (8, 40), "opus": (4, 20), "sonnet": (2, 10), "haiku": (0.10, 0.50)}
spent = {"total": 0.0}
_lock = threading.Lock()


def add_cost(model, u):
    inp, out = next((p for k, p in PRICES.items() if k in model), (0, 0))
    cost = (u.get("input_tokens", 0) * inp + u.get("cache_creation_input_tokens", 0) * inp * 1.25
            + u.get("cache_read_input_tokens", 0) * inp * 0.1 + u.get("output_tokens", 0) * out) / 1e6
    with _lock:
        spent["total"] += cost


def parse(spec):
    """'claude-...' or 'anthropic:claude-...' -> the Claude model id."""
    if ":" in spec:
        provider, spec = spec.split(":", 1)
        if provider != "anthropic":
            raise RuntimeError(f"unknown provider '{provider}': only Anthropic models are supported")
    if not spec:
        raise RuntimeError("empty model name")
    return spec


def _key():
    k = os.getenv(KEY_NAME)
    if not k:
        raise RuntimeError(f"{KEY_NAME} is not set")
    return k


_urlopen = urllib.request.urlopen      # tests replace this


def _retry_after(e, attempt):
    """How long the API asks us to wait (Retry-After), at least the backoff, capped at 90s."""
    hinted = int(e.headers.get("Retry-After", "0") or 0) if e.headers else 0
    return min(max(hinted, 2 ** attempt), 90)


def _open(req):
    err, host = "unknown", urllib.parse.urlparse(req.full_url).netloc
    for attempt in range(RETRIES):
        try:
            return _urlopen(req, timeout=getattr(ROLE, "timeout", None) or TIMEOUT)
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace")
            if e.code not in RETRY_CODES:
                raise RuntimeError(f"API error {e.code}: {body[:300]}")
            if e.code == 429 and re.search(r"PerDay|per day|daily", body, re.I):
                raise RuntimeError(f"{host}: daily quota used up. Try tomorrow, or another model.")
            err = f"{host} busy or rate-limited ({e.code})"
            wait = _retry_after(e, attempt)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            err, wait = f"network ({host}): {e}", 2 ** attempt
        if attempt < RETRIES - 1:
            print(f"[llm] {err} - retrying in {wait}s", file=sys.stderr)
            time.sleep(wait)
    raise RuntimeError(f"Gave up after retries: {err}")


ROLE = threading.local()   # which part of the engine is calling (e.g. "persona"), for per-role settings below


def _request(model, system, messages, max_tokens, stream):
    # Some Claude models think before answering, and thinking counts against max_tokens: without headroom
    # a short limit can be spent entirely on thinking and the answer comes back empty.
    headroom = int(os.getenv("ANTHROPIC_TOKEN_HEADROOM", "3000"))
    body = {"model": model, "max_tokens": max_tokens + headroom, "system": system, "messages": messages}
    role = getattr(ROLE, "name", None)
    if role:      # e.g. PERSONA_EFFORT=low, PERSONA_THINKING=between_tools (thinking off on Sonnet 5.5)
        effort, thinking = os.getenv(f"{role.upper()}_EFFORT"), os.getenv(f"{role.upper()}_THINKING")
        if effort:
            body["output_config"] = {"effort": effort}
        if thinking:
            body["thinking"] = {"type": thinking}
    if stream:
        body["stream"] = True
    return urllib.request.Request(
        "https://api.anthropic.com/v1/messages", data=json.dumps(body).encode(),
        headers={"x-api-key": _key(), "anthropic-version": "2023-06-01", "content-type": "application/json"})


def missing_keys(specs):
    """Names of the environment variables the given models need but don't have."""
    for s in specs:
        parse(s)
    return [KEY_NAME] if specs and not os.getenv(KEY_NAME) else []


TIMING = os.getenv("MIDWIFE_TIMING") == "1"    # local diagnosis only: times and token counts, never content


def _timing(model, t0, first, u, stop):
    if TIMING:
        print(f"[timing] {model}: first text {first if first is None else round(first, 2)}s, total "
              f"{time.monotonic() - t0:.2f}s, input {u.get('input_tokens', 0)} uncached / "
              f"{u.get('cache_read_input_tokens', 0)} cached / {u.get('cache_creation_input_tokens', 0)} written, "
              f"output {u.get('output_tokens', 0)}, stop {stop}", file=sys.stderr, flush=True)


def complete(spec, system, messages, max_tokens):
    """Returns (text, stop_reason)."""
    model = parse(spec)
    t0 = time.monotonic()
    with _open(_request(model, system, messages, max_tokens, False)) as r:
        data = json.load(r)
    add_cost(model, data.get("usage", {}))
    _timing(model, t0, None, data.get("usage", {}), data.get("stop_reason"))
    return "".join(b.get("text", "") for b in data["content"] if b.get("type") == "text"), data.get("stop_reason")


def stream(spec, system, messages, max_tokens, holder=None, cancelled=None):
    """Yields text deltas; holder["stop_reason"] is set at the end. Stops early if cancelled is set."""
    holder = {} if holder is None else holder
    model = parse(spec)
    t0, first = time.monotonic(), None
    r = _open(_request(model, system, messages, max_tokens, True))
    usage = {}
    try:
        with r:
            for raw in r:
                if cancelled is not None and cancelled.is_set():
                    return
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                ev = json.loads(line[5:].strip())
                t = ev.get("type")
                if t == "message_start":
                    usage.update(ev["message"].get("usage", {}))
                elif t == "content_block_delta" and ev["delta"].get("type") == "text_delta":
                    if first is None:
                        first = time.monotonic() - t0
                    yield ev["delta"]["text"]
                elif t == "message_delta":
                    usage.update(ev.get("usage", {}))
                    holder["stop_reason"] = ev.get("delta", {}).get("stop_reason")
                elif t == "error":
                    raise RuntimeError(f"API error: {ev.get('error', {}).get('message', '')}")
    except (OSError, ValueError) as e:
        raise RuntimeError(f"stream broken: {e}")
    finally:
        add_cost(model, usage)
        _timing(model, t0, first, usage, holder.get("stop_reason"))
