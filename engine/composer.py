"""The COMPOSER: assembles what the model sees, from the SELF (who the character is), the user's notebook
(who they are; the history of their conversations) and the dialogue.

Each part's meaning and order are explicit here:
  system block 1: the self (long-lived; cached)
  system block 2: the user's notebook, each kind under its own heading
  messages:       the dialogue so far; the end of it is a cache breakpoint (session._cached), so each turn
                  reads the earlier turns from the cache
  last message:   [PRIVATE CONTEXT] (a tension check's finding, the EXPLAIN note) + the user's message. It
                  changes every turn and is never kept in the history, so it sits after the breakpoint.
"""
from . import experience as X

HEADINGS = {
    "diary": "### THEIR NOTEBOOK (who they are, in their own words; shared with you by them)",
    "relationship": "### YOUR CONVERSATIONS WITH THEM",
}
EMPTY = {"diary": "(nothing yet)", "relationship": "(nothing yet: you're just getting to know each other)"}
NO_MEMORY = "### THEM\nYou remember nothing of this person from before."


def experience_text(pack, user):
    """Block 2: what the character may know of this person, and nothing else."""
    if user is None:
        return NO_MEMORY
    kinds, parts = pack.experience_kinds(), []
    exp, settings = user.get("experience", {}), user.get("settings", {})
    for kind in ("diary", "relationship"):
        if kind not in kinds or kind not in exp:
            continue
        if kind == "diary" and not settings.get("share_diary", True):
            continue
        parts.append(f"{HEADINGS[kind]}\n{X.render(exp[kind], pack.rules(kind)) or EMPTY[kind]}")
    return "\n\n".join(parts)


def system(pack, experience):
    blocks = [{"type": "text", "text": pack.self_text(), "cache_control": {"type": "ephemeral"}}]
    if experience:
        blocks.append({"type": "text", "text": experience})
    return blocks


def turn(user_message, private=()):
    """The last message: the private notes (one or more lines each), then what the user said."""
    ctx = [p for p in private if p]
    return ("[PRIVATE CONTEXT]\n" + "\n\n".join(ctx) + "\n[/PRIVATE CONTEXT]\n\n" if ctx else "") + user_message
