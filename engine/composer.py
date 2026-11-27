"""The COMPOSER: assembles what the model sees, from the SELF (who the character is), its EXPERIENCE
(what it has learned: its own notebook, topped by its seed; the user's notebook; the history of their
conversations) and the dialogue.

Each part's meaning and order are explicit here:
  system block 1: the self (long-lived; cached)
  system block 2: experience, each kind under its own heading, highest layers first (the character's own
                  experience can instead go only to the helpers that check the persona: "in_persona": false)
  messages:       the dialogue so far; the end of it is a cache breakpoint (session._cached), so each turn
                  reads the earlier turns from the cache
  last message:   [PRIVATE CONTEXT] (claims, thread, tension, route, critic notes) + the user's message. It
                  changes every turn and is never kept in the history, so it sits after the breakpoint.
"""
from . import experience as X

HEADINGS = {
    "own": "### YOUR EXPERIENCE",
    "diary": "### THEIR NOTEBOOK (who they are, in their own words; shared with you by them)",
    "relationship": "### YOUR CONVERSATIONS WITH THEM",
}
EMPTY = {"diary": "(nothing yet)", "relationship": "(nothing yet: you're just getting to know each other)"}
NO_MEMORY = "### THEM\nYou remember nothing of this person from before."


def experience_text(pack, own, user):
    """Block 2: the experience the character may draw on, and nothing else."""
    kinds, parts = pack.experience_kinds(), []
    if own and "own" in kinds and pack.rules("own").get("in_persona", True):
        r = X.render(own, pack.rules("own"))
        if r:
            parts.append(f"{HEADINGS['own']}\n{r}")
    if user is None:
        parts.append(NO_MEMORY)
        return "\n\n".join(parts)
    exp, settings = user.get("experience", {}), user.get("settings", {})
    for kind in ("diary", "relationship"):
        if kind not in kinds or kind not in exp:
            continue
        if kind == "diary" and not settings.get("share_diary", True):
            continue
        parts.append(f"{HEADINGS[kind]}\n{X.render(exp[kind], pack.rules(kind)) or EMPTY[kind]}")
    return "\n\n".join(parts)


def lessons_text(pack, own):
    """The character's own experience (its seed and lessons), for the helpers that check the persona,
    when the pack keeps it out of the persona's prompt ("in_persona": false). Else ""."""
    if not own or "own" not in pack.experience_kinds() or pack.rules("own").get("in_persona", True):
        return ""
    return X.render(own, pack.rules("own")) or ""


def system(pack, experience):
    blocks = [{"type": "text", "text": pack.self_text(), "cache_control": {"type": "ephemeral"}}]
    if experience:
        blocks.append({"type": "text", "text": experience})
    return blocks


def turn(pack, user_message, reader, claims_block, notes=None, hard=False):
    """The last message: private context, then what the user said."""
    ctx = []
    shown = set(pack.meta.get("private_context", ["claims", "thread", "tension", "route", "notes"]))   # which the persona sees
    cb = claims_block(reader["claims"], reader["focus"]) if "claims" in shown else ""
    if cb:
        ctx.append(cb)
    if reader.get("thread") and "thread" in shown:
        ctx.append(f"THREAD: {reader['thread']}")
    if reader.get("tension") and "tension" in shown:
        ctx.append(f"TENSION: {reader['tension']}")
    if reader.get("route") and "route" in shown:            # the router's note (engine/router.py)
        ctx.append(f"ROUTE: {reader['route']}")
    if notes and "notes" in shown:
        ctx.append(f"CRITIC NOTES ON YOUR PREVIOUS REPLY{' (HARD)' if hard else ''}:\n{notes}")
    msg = ("[PRIVATE CONTEXT]\n" + "\n\n".join(ctx) + "\n[/PRIVATE CONTEXT]\n\n" if ctx else "") + user_message
    return msg
