"""The ROUTER (optional, per pack): tells the persona each turn whether the talk is in one of its character's
core premise regions, or not.

A pack turns it on with
  "router": {"premises": "experience/premises.json", "threshold": 0.6}
where the premises file is {"premises": [{"id", "text", "short", "reasoning", "region", "kind": "core"|"derived",
"parents": [...], "sources": [...]}, ...]} ("short": optional, for the brief list). Pack.from_files reads it into the pack, so it is fingerprinted.

Each turn the DETECTOR names the nearest core premise, or none, with a confidence. The default detector is the
reader helper (no extra call): the engine adds the premise regions to the reader's fixed prompt and the reader
adds "nearest_core" to its JSON, parsed strictly here (anything malformed counts as none). Like the reader's
other findings, it shapes the NEXT reply: the persona never waits for it. DETECT is a plain function, so another
detector (e.g. a deterministic embedding match) can replace it: f(tree, reader, convo, user) -> (id or None, conf).

The composer puts the router's note in the turn's private context, after the cached prefix (the self and the
history stay byte-for-byte the same). The note's wording is the pack's: prompts "router_core" (with
{{route_premise}} and {{route_reasoning}}) and "router_other" (with {{route_premises}}); plain defaults otherwise.
"""
import re

ID = re.compile(r"^[a-z0-9_]{1,40}$")
DEFAULT_CORE = "Core region: {{route_premise}}. Its reasoning: {{route_reasoning}}"
DEFAULT_OTHER = "Not one of your core regions. Your premises, briefly: {{route_premises}}"


def tree(pack):
    """The pack's premise tree, ready to route on, or None when the pack has no router (or a broken one)."""
    cfg = pack.meta.get("router")
    if not isinstance(cfg, dict) or not isinstance(cfg.get("premises"), dict):
        return None
    ps = [p for p in cfg["premises"].get("premises", []) if isinstance(p, dict) and ID.match(str(p.get("id", "")))
          and isinstance(p.get("text"), str) and isinstance(p.get("reasoning"), str)]
    if not ps:
        return None
    return {"premises": ps, "by_id": {p["id"]: p for p in ps}, "threshold": float(cfg.get("threshold", 0.6))}


def reader_addendum(t):
    """Added to the reader's fixed prompt (so it stays cached): the regions, and the one extra key to return."""
    rows = "\n".join(f"- {p['id']}: {p.get('region') or p['text']}" for p in t["premises"])
    return ("\n\n4. NEAREST CORE PREMISE. The AI holds these premises; each line is an id and the region of talk it "
            f"covers:\n{rows}\nIf the user's latest message is squarely inside one region (the value or question it "
            "names is what they are talking about, not just a word in common), add \"nearest_core\": {\"id\": "
            "\"<id>\", \"confidence\": <0 to 1>} to your JSON. Otherwise add \"nearest_core\": null. Most messages "
            "are in none.")


def parse_nearest(data, ids):
    """The reader's nearest_core, strictly: (id, confidence) or None. Malformed counts as none."""
    v = data.get("nearest_core") if isinstance(data, dict) else None
    if not isinstance(v, dict) or set(v) != {"id", "confidence"}:
        return None
    pid, c = v["id"], v["confidence"]
    if not isinstance(pid, str) or pid not in ids:
        return None
    if isinstance(c, bool) or not isinstance(c, (int, float)) or not 0 <= c <= 1:
        return None
    return pid, float(c)


def reader_detector(t, reader, convo, user):
    return reader.get("nearest") or (None, 0.0)


DETECT = reader_detector


def decide(t, reader, convo, user):
    """The premise id to route to this turn, or None. Any failure of the detector counts as none."""
    try:
        pid, conf = DETECT(t, reader, convo, user)
        return pid if pid in t["by_id"] and float(conf) >= t["threshold"] else None
    except Exception:
        return None


def note(pack, t, pid):
    """The private note for the persona: the core region's premise and reasoning, or the brief list of premises."""
    p = t["by_id"].get(pid) if pid else None
    if p:
        text = pack.text("router_core") if pack.has("router_core") else DEFAULT_CORE
        fill = {"route_premise": p["text"].rstrip("."), "route_reasoning": p["reasoning"]}
    else:
        text = pack.text("router_other") if pack.has("router_other") else DEFAULT_OTHER
        core = [x for x in t["premises"] if x.get("kind", "core") == "core"]
        fill = {"route_premises": "; ".join(str(x.get("short") or x["text"]).rstrip(".") for x in core) + "."}
    return re.sub(r"\{\{(route_\w+)\}\}", lambda m: fill.get(m.group(1), m.group(0)), text)
