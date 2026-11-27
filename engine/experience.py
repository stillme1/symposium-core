"""EXPERIENCE: what a character learns from dialogues, kept in layers. This is the generic
machinery; the rules and prompts that decide what's worth keeping come from the pack.

An experience record:
  material  ->  every `every` units, one NOMINATION (a candidate idea), via prompt `nominate`
  cache     ->  holds up to `cache` nominations; when full, prompt `page` condenses them into
                0..n survivors, which become one PAGE in layer 1
  layers    ->  when a layer holds `pages` pages, prompt `level` picks winners from all of them,
                which become one page in the layer above; the pages move to the archive
  top       ->  when the top layer is full: "seed" = the winners wait as a proposal for human review,
                and once approved join the seed; "roll" = the oldest page moves to the archive
  seed      ->  the highest level, above every layer: lessons the character starts with, plus approved
                proposals. Shown first, never held by the brake. Learning reaches the seed at most:
                never the character's self or the platform's prompt.
  archive   ->  every nomination ever made, with its outcome, and every page that moved up

Every idea carries a count and first/last-seen dates; when ideas merge, counts add up.

Rules (pack.json, per kind of experience):
  {"every": 20, "cache": 10, "pages": 5, "depth": 4, "top": "roll" | "seed",
   "cache_visible": true, "max_keep": 10, "material_chars": 40000,
   "quarantine_exchanges": 0, "quarantine_sources": 0, "min_layer": 1,
   "prompts": {"nominate": "...", "page": "...", "level": "...", "validate": "... (optional)"}}

Brake (optional): an idea is shown only once at least `quarantine_exchanges` more exchanges, from at least
`quarantine_sources` more sources (separate conversations), have come in since it was first nominated, with no later
condensing dropping it; and only if it sits in layer `min_layer` or higher. So new ideas change the character slowly,
and a flood of conversations from a few sources can't rush one through. Ideas marked "seed", validated before
deployment, are exempt. The record counts all exchanges and sources it has taken in.
Validator (optional): after every page shift and level-up, prompt `validate` examines each kept idea on its
own and answers {"decision": "keep" | "demote" | "edit" | "replace", "text": "..."}; demoted ideas are dropped,
edited or replaced ones take the new text. Every decision is archived.
Ideas may be marked "inductive" (generalised from cases); only those show how often they were seen.

`ask(prompt_text, material_text) -> model text` is passed in, so this file never calls a model itself.
Kinds used by Midwife: "own" (the character's, from consented texts), "diary" and "relationship" (per user).
"""
import json
import re
import uuid

VERSION = 1
ARCHIVE_MAX = 5000


def new(kind):
    return {"kind": kind, "version": VERSION, "pending": [], "pending_units": 0, "seen_units": 0, "seen_sources": 0, "seed": [],
            "cache": [], "layers": [], "archive": [], "proposals": []}


def validate(nb, kind):
    if not isinstance(nb, dict) or nb.get("kind") != kind:
        return new(kind)
    out = new(kind)
    for k in out:
        if k in nb and isinstance(nb[k], type(out[k])):
            out[k] = nb[k]
    return out


def _id():
    return uuid.uuid4().hex[:12]


def _json(text):
    m = re.search(r"\{.*\}", text or "", re.S)
    try:
        return json.loads(m.group(0)) if m else {}
    except ValueError:
        return {}


def _archive(nb, record):
    nb["archive"].append(record)
    del nb["archive"][:-ARCHIVE_MAX]


def _set_outcome(nb, ids, outcome):
    for r in nb["archive"]:
        if r.get("id") in ids and r.get("stage") == "nomination" and r.get("outcome") == "pending":
            r["outcome"] = outcome


def add_material(nb, items, rules, ask, today):
    """items: [(text, units)], e.g. one per exchange (units=1), or one consented text worth its
    exchanges. Makes nominations, page shifts and level-ups as the counts are reached."""
    every = int(rules.get("every", 20))
    for text, units in items:
        nb["pending"].append(text)
        nb["pending_units"] += int(units)
        nb["seen_units"] = nb.get("seen_units", 0) + int(units)
        nb["seen_sources"] = nb.get("seen_sources", 0) + 1
        if nb["pending_units"] >= every:     # one nomination per crossing, from all material so far
            _nominate(nb, rules, ask, today)
            nb["pending_units"] %= every
    # bound the raw material carried between sessions
    limit = int(rules.get("material_chars", 40000))
    while sum(len(t) for t in nb["pending"]) > limit and len(nb["pending"]) > 1:
        nb["pending"].pop(0)
    return nb


def _nominate(nb, rules, ask, today):
    material = "\n\n".join(nb["pending"])
    text = (ask(rules["prompts"]["nominate"], material) or "").strip()
    nb["pending"] = []                    # only once the model has answered: a failed call loses nothing
    if not text or text.upper().startswith("NOTHING"):
        _archive(nb, {"id": _id(), "stage": "nomination", "text": "", "outcome": "empty", "made": today})
        return
    n = {"id": _id(), "text": text[:2000], "count": 1, "first": today, "last": today,
         "at_units": nb.get("seen_units", 0), "at_sources": nb.get("seen_sources", 0)}
    nb["cache"].append(n)
    _archive(nb, {**n, "stage": "nomination", "outcome": "pending", "made": today})
    add_direct(nb, [], rules, ask, today)          # runs the page shift if the cache is now full


def add_direct(nb, texts, rules, ask, today):
    """Puts texts straight into the cache as nominations (e.g. what the user asked to keep)."""
    for t in texts:
        n = {"id": _id(), "text": t[:2000], "count": 1, "first": today, "last": today,
             "at_units": nb.get("seen_units", 0), "at_sources": nb.get("seen_sources", 0)}
        nb["cache"].append(n)
        _archive(nb, {**n, "stage": "nomination", "outcome": "pending", "made": today, "direct": True})
    if len(nb["cache"]) >= int(rules.get("cache", 10)):
        _page_shift(nb, rules, ask, today)
    return nb


def _survivors(out, pool, max_keep):
    """Turns the model's {"keep": [{"text", "from": [ids]}]} into ideas with summed counts."""
    by_id = {x["id"]: x for x in pool}
    kept, used = [], set()
    for k in (out.get("keep") or [])[:max_keep]:
        if not isinstance(k, dict) or not str(k.get("text", "")).strip():
            continue
        src = [by_id[i] for i in k.get("from", []) if i in by_id] or []
        used.update(x["id"] for x in src)
        kept.append({"id": _id(), "text": str(k["text"])[:2000],
                     "inductive": bool(k.get("inductive")) or any(x.get("inductive") for x in src),
                     "count": sum(x.get("count", 1) for x in src) or 1,
                     "first": min((x["first"] for x in src), default=None),
                     "last": max((x["last"] for x in src), default=None),
                     # a merged idea is as new as its newest part, so merging can't rush a fresh lesson through
                     "at_units": max((x.get("at_units", 0) for x in src), default=0),
                     "at_sources": max((x.get("at_sources", 0) for x in src), default=0),
                     "from": [x["id"] for x in src]})
    return kept, used


def _validate(nb, kept, rules, ask, today, stage):
    """Each kept idea examined on its own by a separate prompt; decisions applied and archived."""
    prompt = rules.get("prompts", {}).get("validate")
    if not prompt:
        return kept
    out = []
    for k in kept:
        v = _json(ask(prompt, json.dumps({"lesson": k["text"]}, ensure_ascii=False)))
        decision = v.get("decision") if v.get("decision") in ("keep", "demote", "edit", "replace") else "keep"
        new = str(v.get("text") or "").strip()[:2000]
        _archive(nb, {"id": k["id"], "stage": f"validation, {stage}", "decision": decision,
                      "text": k["text"], "new_text": new if decision in ("edit", "replace") else None, "made": today})
        if decision == "demote":
            continue
        if decision in ("edit", "replace") and new:
            k = {**k, "text": new, "validated": decision}
        out.append(k)
    return out


def _listing(pool):
    return json.dumps([{"id": x["id"], "text": x["text"], "count": x.get("count", 1),
                        "first": x.get("first"), "last": x.get("last")} for x in pool], ensure_ascii=False)


def _page_shift(nb, rules, ask, today):
    pool = nb["cache"]
    out = _json(ask(rules["prompts"]["page"], _listing(pool)))
    kept, used = _survivors(out, pool, int(rules.get("max_keep", 10)))
    for k in kept:
        k["first"] = k["first"] or today
        k.setdefault("at_units", nb.get("seen_units", 0)); k.setdefault("at_sources", nb.get("seen_sources", 0))
        k["last"] = k["last"] or today
    kept = _validate(nb, kept, rules, ask, today, "page shift")
    _set_outcome(nb, used, "kept")
    _set_outcome(nb, {x["id"] for x in pool} - used, "dropped")
    nb["cache"] = []
    if not nb["layers"]:
        nb["layers"].append([])
    nb["layers"][0].append({"id": _id(), "made": today, "nominees": kept})
    _level_up(nb, 0, rules, ask, today)


def _level_up(nb, i, rules, ask, today):
    pages, depth = int(rules.get("pages", 5)), int(rules.get("depth", 4))
    layer = nb["layers"][i]
    if len(layer) < pages:
        return
    pool = [x for p in layer for x in p["nominees"]]
    for p in layer:
        _archive(nb, {**p, "stage": f"page, layer {i + 1}", "moved": today})
    if i + 1 < depth:
        out = _json(ask(rules["prompts"]["level"], _listing(pool))) if pool else {}
        kept, used = _survivors(out, pool, int(rules.get("max_keep", 10)))
        _archive_level(nb, pool, used, i, today)
        kept = _validate(nb, kept, rules, ask, today, f"level-up to layer {i + 2}")
        nb["layers"][i] = []
        while len(nb["layers"]) <= i + 1:
            nb["layers"].append([])
        nb["layers"][i + 1].append({"id": _id(), "made": today, "nominees": kept})
        _level_up(nb, i + 1, rules, ask, today)
    elif rules.get("top") in ("seed", "prompt"):
        out = _json(ask(rules["prompts"]["level"], _listing(pool))) if pool else {}
        kept, used = _survivors(out, pool, int(rules.get("max_keep", 10)))
        _archive_level(nb, pool, used, i, today)
        kept = _validate(nb, kept, rules, ask, today, "proposal for the seed")
        nb["proposals"].append({"id": _id(), "made": today, "nominees": kept, "status": "awaiting review"})
        nb["layers"][i] = []
    else:                                     # "roll": keep the newest pages
        nb["layers"][i] = layer[-(pages - 1):]


def _archive_level(nb, pool, used, i, today):
    """Records the outcome of every idea at a level-up, so drops are never silent."""
    for x in pool:
        _archive(nb, {"id": x["id"], "text": x["text"], "stage": f"level-up from layer {i + 1}",
                      "outcome": "kept" if x["id"] in used else "dropped", "moved": today})


def _survived(idea, nb, units, sources):
    """Enough exchanges, from enough separate sources, have come in since the idea was first nominated."""
    if idea.get("seed") or (not units and not sources):   # seed lessons were validated before deployment
        return True
    return (nb.get("seen_units", 0) - idea.get("at_units", 0) >= units
            and nb.get("seen_sources", 0) - idea.get("at_sources", 0) >= sources)


def _line(x):
    extra = f" (generalised from {x.get('count', 1)} cases)" if x.get("inductive") else ""
    return f"- {x['text']}{extra}"


def render(nb, rules, show_cache=None, today=None):
    """What the persona sees. Higher layers first. The brake hides ideas that are too new or too low."""
    show_cache = rules.get("cache_visible", True) if show_cache is None else show_cache
    units, sources = int(rules.get("quarantine_exchanges", 0)), int(rules.get("quarantine_sources", 0))
    min_layer = int(rules.get("min_layer", 1))
    lines = []
    if nb.get("seed"):
        lines.append("Most examined:")
        lines += [_line(x) for x in nb["seed"]]
    for i in range(len(nb["layers"]) - 1, -1, -1):
        if i + 1 < min_layer:
            continue
        ideas = [x for p in nb["layers"][i] for x in p["nominees"] if _survived(x, nb, units, sources)]
        if ideas:
            lines.append(f"Layer {i + 1}:")
            lines += [_line(x) for x in ideas]
    if show_cache and nb["cache"]:
        lines.append("Recent, unconfirmed (not yet condensed; weigh below the layers):")
        lines += [f"- {x['text']}" for x in nb["cache"]]
    return "\n".join(lines)


def view(nb):
    """For the owner: every entry they can see and delete, with where it lives."""
    out = [{"id": x["id"], "where": "recent", "text": x["text"], "count": x.get("count", 1),
            "first": x.get("first"), "last": x.get("last")} for x in nb["cache"]]
    for i, layer in enumerate(nb["layers"]):
        for p in layer:
            out += [{"id": x["id"], "where": f"layer {i + 1}", "text": x["text"], "count": x.get("count", 1),
                     "first": x.get("first"), "last": x.get("last")} for x in p["nominees"]]
    return {"entries": out, "archived": sum(1 for r in nb["archive"] if r.get("text"))}


def delete_entry(nb, entry_id):
    """Removes an entry everywhere it appears, archive included. Returns True if found."""
    found = False
    before = len(nb["cache"])
    nb["cache"] = [x for x in nb["cache"] if x["id"] != entry_id]
    found |= len(nb["cache"]) != before
    for layer in nb["layers"]:
        for p in layer:
            before = len(p["nominees"])
            p["nominees"] = [x for x in p["nominees"] if x["id"] != entry_id]
            found |= len(p["nominees"]) != before
    before = len(nb["archive"])
    nb["archive"] = [r for r in nb["archive"] if r.get("id") != entry_id]
    found |= len(nb["archive"]) != before
    return found


def approve(nb, proposal_id, today):
    """A person approved a proposal: its lessons join the seed, the highest level."""
    for p in nb["proposals"]:
        if p["id"] == proposal_id and p["status"] == "awaiting review":
            nb["seed"] += [{**x, "seed": "promoted", "promoted": today} for x in p["nominees"]]
            p["status"] = "approved"
            return True
    return False
