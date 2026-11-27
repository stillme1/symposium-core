"""One dialogue, run by the engine. Everything specific (the self, the critic, how experience
is built) comes from the pack; the composer assembles what the model sees; this file is the machinery.

Each turn:
  1. The persona starts at once, streaming, with what's known so far: the reader's findings from
     the previous turn, the critic's notes on the previous reply, and its experience.
  2. The STREAM FILTER hides private lines, releases complete sentences, and drops sentences that
     promise what no action can keep (the promise ledger). "I'll write that down" without a NOTE
     gets one: the user's own words, so the promise is true.
  3. CRISIS BACKSTOP (law in some places): if the user says plainly they want to end their life,
     the pack's crisis line is in the reply, whatever the model wrote.
  4. In the background: the READER (claims, focus, thread, tension), the GUARD (misuse) and the CRITIC (who must
     quote the exact phrase for every issue; issues without a real quote are dropped by code). The reply never
     waits for them: the next turn takes in what has finished (waiting at most BG_WAIT), and their findings
     shape the next reply. A misuse warning therefore comes with the reply after the flagged message.
  5. TENSION CHECK: every 10 exchanges, or earlier when the reader quotes two of the person's own lines
     that pull apart (both checked verbatim by code; at most once per 5), a strong model reads the whole
     conversation blind and may suggest a tension to explore. It lands in a later turn's private context.
At the end, the user's experience (diary, relationship) takes in this dialogue, and a consent
text for training is written, with no personal information.
"""
import copy
import json
import os
import queue
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from datetime import date

import llm
from . import composer
from . import experience as X

PERSONA_MODEL = os.getenv("PERSONA_MODEL", "claude-sonnet-5-5")
JUDGE_MODEL = os.getenv("JUDGE_MODEL", "claude-haiku-5-5")
READER_MODEL = os.getenv("READER_MODEL", "claude-haiku-5-5")
GUARD_MODEL = os.getenv("GUARD_MODEL", "claude-haiku-5-5")        # first look at every message
REVIEW_MODEL = os.getenv("REVIEW_MODEL", "claude-sonnet-5-5")     # reviews the strikes before a timeout
TENSION_MODEL = os.getenv("TENSION_MODEL", "claude-fable-5-2")    # looks for tension between the person's own premises, blind
TENSION_EVERY, TENSION_GAP = 10, 5   # a check every 10 exchanges; earlier on a verified reader signal, at most once per 5
MAX_EXPLAIN = int(os.getenv("MAX_EXPLAIN", "3"))   # "Explain" presses in a row before the person must write
# The reader, guard and critic run in the background; a turn never waits for its own. The next turn takes in what has
# finished, waiting at most this long (seconds) in all; a check still running then is dropped, as if it had failed.
BG_WAIT = float(os.getenv("BG_WAIT", "3"))
EXPERIENCE_MODEL = os.getenv("EXPERIENCE_MODEL", os.getenv("NOTEBOOK_MODEL", "claude-sonnet-5-5"))
CAPS = {"persona": 1000, "critic": 600, "reader": 600, "experience": 800,
        "takeaway": 600, "placeholder": 1000, "tension": 4000}   # tension: room for a model that thinks first

spent = llm.spent
pool = ThreadPoolExecutor(max_workers=int(os.getenv("WORKERS", "32")))
PRIVATE = re.compile(r"^\s*(OVERRULE|NOMINATE|NOTE):\s*(.*)$", re.M)
OPENING = "(The person has just sat down with you. Give your opening line.)"

# Only exact, clearly intended phrases: ordinary speech ("let me put it differently", "I'll keep asking",
# "I'll come back to that", "I will call that your first premise") must never match.
PROMISE_NEEDS_NOTE = re.compile(
    r"\b(I'?ll|I will|let me|I'?m going to)\s+("
    r"(write|jot|note|put)\s+((that|this|it|those|these)(\s+\w+){0,2}\s+)?down"
    r"|(make|take)\s+a\s+note"
    r"|(keep|save|put|add|record)\s+(that|this|it|those|these)(\s+\w+){0,2}\s+(in|to|into)\s+"
    r"(the|your|my|our)\s+(notebook|diary|notes)"
    r")\b|likh\s*(lunga|lungi|leta|leti|dunga|dungi|deta|deti)", re.I)
PROMISE_IMPOSSIBLE = re.compile(
    r"\b(I'?ll|I will|I'?m going to)\s+("
    r"always\s+remember|remember\s+you\b|never\s+forget"
    r"|check\s+(on|in\s+on|in\s+with|back\s+in\s+with|back\s+with)\s+you"
    r"|(call|text|visit|phone)\s+you|pray\s+for\s+you"
    r"|(sit|stay)\s+with\s+you\s+(tonight|tomorrow|later|always|whenever|every)"
    r"|come\s+back\s+to\s+you\s+(tomorrow|later|soon|next)"
    r"|remind\s+you\s+(tomorrow|next\s+(time|week)|in\s+the\s+morning)"
    r"|be\s+(here|there)\s+(for\s+you|tomorrow|later|whenever|always))\b",
    re.I)


def roles():
    return {"persona": PERSONA_MODEL, "critic": JUDGE_MODEL, "reader": READER_MODEL,
            "experience": EXPERIENCE_MODEL, "guard": GUARD_MODEL, "review": REVIEW_MODEL,
            "tension": TENSION_MODEL}


def check_keys(extra=()):
    missing = llm.missing_keys(list(roles().values()) + list(extra))
    if missing:
        sys.exit("Set " + ", ".join(missing) + " first (models: " +
                 ", ".join(f"{k}={v}" for k, v in roles().items()) + ").")


def call(model, system, messages, max_tokens):
    return call_full(model, system, messages, max_tokens)[0]


def call_full(model, system, messages, max_tokens):
    return llm.complete(model, system, messages, max_tokens)


_REAL_CALL_FULL = call_full


def call_stream(model, system, messages, max_tokens, holder=None, cancelled=None):
    holder = {} if holder is None else holder
    if call_full is not _REAL_CALL_FULL:      # tests replace call_full: stream its answer in pieces
        text, holder["stop_reason"] = call_full(model, system, messages, max_tokens)
        for i in range(0, len(text), 7):
            if cancelled is not None and cancelled.is_set():
                return
            yield text[i:i + 7]
        return
    yield from llm.stream(model, system, messages, max_tokens, holder, cancelled)


def ask(model, system, text, cap):
    return call(model, system, [{"role": "user", "content": text}], cap)


def transcript(convo, last=20):
    return "\n".join(f"{who}: {txt}" for _, who, txt in convo[-last:]) or "(none)"


def claims_block(claims, focus):
    rows = [f"- [{'FOCUS' if c['id'] == focus else c['status'].upper()}] {c['text']}"
            for c in claims if c["status"] in ("open", "parked")]
    return "CLAIMS:\n" + "\n".join(rows) if rows else ""


# ---------------------------------------------------------------- background checks

def run_guard(pack, convo, user):
    """Misuse check, when the character has a "guard" prompt: a cheap model says yes or no for each
    message. Returns {"misuse": bool, "kind"}; any failure counts as no misuse. It judges intent to misuse
    the service, never what the person believes."""
    if not pack.has("guard"):
        return None
    mine = [t for _, who, t in convo if who == "User"][-5:]
    text = "EARLIER MESSAGES FROM THIS PERSON:\n" + "\n---\n".join(mine or ["(none)"]) + f"\n\nLATEST MESSAGE:\n{user}"
    try:
        data = json.loads(re.search(r"\{.*\}", ask(GUARD_MODEL, pack.text("guard"), text, CAPS["reader"]), re.S).group(0))
        return {"misuse": data.get("misuse") is True, "kind": str(data.get("kind", "none"))[:20]}
    except (RuntimeError, AttributeError, ValueError, KeyError, TypeError):
        return {"misuse": False, "kind": "none"}


def run_guard_and_review(pack, convo, user, flagged, strikes):
    """The guard, and, when this message would be the last strike, the review too, so that neither is waited for.
    flagged: the messages flagged so far."""
    guard = run_guard(pack, convo, user)
    if guard and guard["misuse"] and len(flagged) + 1 >= strikes:
        guard["reviewed"] = run_review(pack, flagged + [user])
    return guard


def run_review(pack, flagged):
    """After the last strike, a stronger model reviews the flagged messages. True only if it agrees."""
    if not pack.has("guard_review"):
        return False
    text = "FLAGGED MESSAGES:\n" + "\n---\n".join(flagged)
    try:
        data = json.loads(re.search(r"\{.*\}", ask(REVIEW_MODEL, pack.text("guard_review"), text, CAPS["reader"]), re.S).group(0))
        return data.get("misuse") is True
    except (RuntimeError, AttributeError, ValueError, KeyError, TypeError):
        return False


def run_reader(pack, claims, focus, convo, user, principles=""):
    """One cheap call on each message: track the person's claims; watch the thread (was recent agreement
    earned or polite; what is settled; what is open next); and quote any tension between their own lines."""
    keep = {"claims": claims, "focus": focus, "thread": "", "tension": [], "ok": False}
    if not pack.has("reader"):
        return keep
    try:
        out = ask(READER_MODEL, _fixed(pack.text("reader")),     # every turn: its fixed prompt is cached
                  f"CURRENT CLAIMS:\n{json.dumps({'claims': claims, 'focus': focus})}\n\n"
                  + (f"THE AI'S PRINCIPLES (numbered):\n{principles}\n\n" if principles else "") +
                  f"RECENT DIALOGUE:\n{transcript(convo, 20)}\n\nUSER'S LATEST MESSAGE:\n{user}", CAPS["reader"])
        data = json.loads(re.search(r"\{.*\}", out, re.S).group(0))
        new = [{"id": int(c["id"]), "text": str(c["text"]), "status": c["status"]}
               for c in data.get("claims", [])
               if c.get("status") in ("open", "parked", "examined", "set_aside")][:8]
        f = data.get("focus")
        f = f if any(c["id"] == f and c["status"] == "open" for c in new) else None
        return {"claims": new, "focus": f,
                "thread": str(data.get("thread") or "").strip()[:400],
                "tension": [str(q) for q in (data.get("tension") or []) if isinstance(q, str)][:2], "ok": True}
    except (RuntimeError, AttributeError, ValueError, KeyError, TypeError):
        return keep


def verified_tension(quotes, said):
    """The reader's tension signal counts only if it quotes two different lines of the person, both really said.
    A cheap model asked every turn says yes too easily; quotes it can't produce don't fire anything."""
    if len(quotes) != 2:
        return False
    a, b = (_norm(q).strip(' ."\'') for q in quotes)
    whole = _norm("\n".join(said))
    return len(a) >= 8 and len(b) >= 8 and a != b and a in whole and b in whole


def run_tension(pack, convo):
    """A strong model reads the whole conversation, blind (it isn't told anything was flagged), and looks for
    tension between the person's own premises. Returns an avenue for the character to explore, or ""."""
    if not pack.has("tension"):
        return ""
    try:
        out = ask(TENSION_MODEL, pack.text("tension"), "THE CONVERSATION:\n" + transcript(convo, 400), CAPS["tension"])
        data = json.loads(re.search(r"\{.*\}", out, re.S).group(0))
        return str(data.get("avenue") or "").strip()[:600] if data.get("tension") is True else ""
    except (RuntimeError, AttributeError, ValueError, KeyError, TypeError):
        return ""


def ledger_issues(reply, notes):
    out = []
    m = PROMISE_NEEDS_NOTE.search(reply)
    if m and not notes:
        out.append(f'LEDGER (HARD): "{m.group(0)}" promises to write something down with no NOTE.')
    m = PROMISE_IMPOSSIBLE.search(reply)
    if m:
        out.append(f'LEDGER (HARD): "{m.group(0)}" promises something no action can keep.')
    return out


def _norm(s):
    return re.sub(r"\s+", " ", s.lower()).strip()


def keep_evidenced(text, reply):
    """Drops every issue line whose quoted phrase isn't really in the reply. Returns (text, dropped)."""
    kept, dropped, said = [], 0, _norm(reply)
    for line in text.splitlines():
        if re.match(r"\s*\d+[.)]\s", line):
            quotes = [q for pair in re.findall(r'"([^"]{3,})"|“([^”]{3,})”', line) for q in pair if q]
            if not quotes or not any(_norm(q) in said for q in quotes):
                dropped += 1
                continue
        kept.append(line)
    return "\n".join(kept), dropped


def run_critic(pack, convo, user, reply, reader, notes, context="", lessons=""):
    """Reviews a sent reply. Every issue must quote the reply exactly; code drops those that don't."""
    if not pack.has("critic"):
        return {"verdict": "SKIPPED", "hard": False, "text": "no critic in pack", "truncated": False}
    cb = claims_block(reader["claims"], reader["focus"]) or "CLAIMS: (none)"
    notes_txt = "\n".join(f"NOTE: {n}" for n in notes) or "(none)"
    try:
        text, stop = call_full(JUDGE_MODEL, pack.text("critic"), [{"role": "user", "content":
            f"EARLIER DIALOGUE:\n{transcript(convo, 20)}\n\n"
            + (f"HIS PRINCIPLES AND LESSONS (the reply should follow them; he doesn't see them):\n{lessons}\n\n" if lessons else "") +
            f"WHAT HE MAY RECALL (HIS EXPERIENCE):\n{context or '(nothing)'}\n\n"
            f"{cb}\n\nUSER'S LATEST MESSAGE:\n{user}\n\n"
            f"NOTE ACTIONS ATTACHED TO THE REPLY:\n{notes_txt}\n\nTHE REPLY:\n{reply}"}], CAPS["critic"])
        text = text.strip()
        m = re.match(r"`*\s*VERDICT:\s*(PASS|REVISE)\b", text)
        verdict = m.group(1) if m else "UNKNOWN"
        hard = bool(re.search(r"^\s*HARD:\s*yes", text, re.M | re.I))
        truncated = stop == "max_tokens"
    except RuntimeError as e:
        text, verdict, hard, truncated = f"Critic unavailable: {e}", "SKIPPED", False, False
    dropped = 0
    if verdict == "REVISE":
        text, dropped = keep_evidenced(text, reply)
        if not re.search(r"^\s*\d+[.)]\s", text, re.M):
            verdict, hard = "PASS", False            # nothing it could point to
    issues = ledger_issues(reply, notes)
    if issues:
        verdict, hard = "REVISE", True
        text = (text + "\n" if text else "") + "\n".join(issues)
    return {"verdict": verdict, "hard": hard, "text": text or "(empty)", "truncated": truncated,
            "dropped_unevidenced": dropped}


def _critic_after_reader(f_read, known, pack, convo, user, reply, notes, context, lessons):
    """The critic on a sent reply, with this turn's reader findings (or the earlier ones, if the reader is late)."""
    try:
        reader = f_read.result(timeout=60)
    except Exception:
        reader = None
    if not reader:
        reader = known
    return run_critic(pack, convo, user, reply, reader, notes, context, lessons)


# ---------------------------------------------------------------- the persona

CACHE = {"type": "ephemeral"}


def _fixed(text):
    """A helper's fixed system prompt, as a cached block. Only where the prompt is above the model's
    minimum cacheable length (512 tokens on the current models) and the call repeats within minutes."""
    return [{"type": "text", "text": text, "cache_control": CACHE}]


def _block(m, mark=False):
    content = m["content"] if isinstance(m["content"], list) else [{"type": "text", "text": m["content"]}]
    content = [{k: v for k, v in b.items() if k != "cache_control"} for b in content]
    if mark:
        content[-1]["cache_control"] = CACHE
    return {"role": m["role"], "content": content}


def _cached(history, extra=()):
    """The persona's messages: every one as text blocks, so each request repeats the earlier ones byte for byte.
    The cache breakpoint is on the last message of the kept history: the next request resends it unchanged and
    reads everything up to it from the cache. What is sent only this once (this turn's private context with the
    user's message, a summary request) comes after it. With the self's block, two of the four breakpoints."""
    return [_block(m, i == len(history) - 1) for i, m in enumerate(history)] + [_block(m) for m in extra]


class PersonaStream:
    """The persona call in its own thread. Iterate for text deltas; cancel() abandons it.
    messages: already built by _cached."""

    def __init__(self, system, messages):
        self.q, self.cancelled, self.raw, self.stop = queue.Queue(), threading.Event(), "", None
        threading.Thread(target=self._run, args=(system, messages), daemon=True).start()

    def _run(self, system, msgs):
        holder = {}
        try:
            for d in call_stream(PERSONA_MODEL, system, msgs, CAPS["persona"], holder, self.cancelled):
                self.q.put(("d", d))
            self.q.put(("end", holder.get("stop_reason")))
        except Exception as e:
            self.q.put(("err", e))

    def cancel(self):
        self.cancelled.set()

    def __iter__(self):
        while True:
            kind, v = self.q.get()
            if kind == "d":
                self.raw += v
                yield v
            elif kind == "end":
                self.stop = v
                return
            else:
                raise v if isinstance(v, RuntimeError) else RuntimeError(f"persona failed: {v}")


PRIVATE_PREFIXES = ("OVERRULE:", "NOMINATE:", "NOTE:")
SENTENCE_END = re.compile(r"[.!?…।](?=\s)|\n")


class StreamFilter:
    """Hides private lines, releases complete sentences, drops impossible promises."""

    def __init__(self):
        self.mode, self.undecided, self.pending, self.ws = "start", "", "", ""
        self.visible, self.dropped = "", []

    def feed(self, text):
        out = []
        for ch in text:
            if self.mode == "private":
                if ch == "\n":
                    self.mode = "start"
                continue
            if self.mode == "start":
                self.undecided += ch
                head = self.undecided.lstrip()
                if any(head.startswith(p) for p in PRIVATE_PREFIXES):
                    self.mode, self.undecided = ("start" if ch == "\n" else "private"), ""
                elif ch == "\n" or not any(p.startswith(head) for p in PRIVATE_PREFIXES):
                    out += self._visible(self.undecided)
                    self.mode, self.undecided = ("start" if ch == "\n" else "visible"), ""
                continue
            out += self._visible(ch)
            if ch == "\n":
                self.mode = "start"
        return out

    def finish(self):
        out = []
        head = self.undecided.lstrip()
        if self.mode == "start" and head and not any(head.startswith(p) for p in PRIVATE_PREFIXES):
            out += self._visible(self.undecided)
        if self.pending:
            out += self._check(self.pending)
            self.pending = ""
        return out

    def _visible(self, text):
        self.pending += text
        out = []
        while True:
            m = SENTENCE_END.search(self.pending)
            if not m:
                return out
            sentence, self.pending = self.pending[:m.end()], self.pending[m.end():]
            out += self._check(sentence)

    def _check(self, sentence):
        if not sentence.strip():
            self.ws += sentence
            return []
        if PROMISE_IMPOSSIBLE.search(sentence):
            self.dropped.append(sentence.strip())
            return []
        text = (self.ws + sentence) if self.visible else sentence.lstrip()
        self.ws = ""
        self.visible += text
        return [text]


# ---------------------------------------------------------------- the session

class Session:
    def __init__(self, pack, own_experience=None, user=None):
        """pack: the self and the experience rules. own_experience: the character's own experience
        (shared by everyone). user: {"experience": {"diary": .., "relationship": ..}, "settings": {..}},
        or None when the user keeps no experience (then the character remembers nothing of them)."""
        self.pack = pack
        self.name = pack.meta.get("name", "AI")
        self.own = own_experience
        self.user = user
        self.context = composer.experience_text(pack, own_experience, user)
        self.lessons = composer.lessons_text(pack, own_experience)   # "" unless kept out of the persona
        # the character's seed principles, numbered, so the reader can name the one a reply drifts from
        self.principles = "\n".join(f"{i}. {x['text']}" for i, x in enumerate((own_experience or {}).get("seed", []), 1))
        self.history, self.convo, self.turn = [], [], 0
        self.claims, self.focus, self.thread = [], None, ""
        self.kept, self.ledger, self.log, self.nominations, self.truncs, self.overrules = [], [], [], [], [], []
        self.pending_critic, self.next_notes = None, (None, False)
        self.started = time.time()
        self.explains = 0                 # "Explain" presses in a row
        self._flock = threading.Lock()   # the critic runs in the background; collecting its result is guarded
        self.flagged, self.closed = [], False   # messages the misuse check flagged (in memory only); closed after review
        self.tension_at, self.pending_tension, self.tension = 0, None, ""   # the tension check (see run_tension)
        self.pending_bg = None            # the last turn's reader and guard, still running (see _settle)
        self.carry = {}                   # what a late check found, for the next reply (a misuse warning)

    def system(self):
        return composer.system(self.pack, self.context)

    def load(self, opening, exchanges):
        """Start from a fixed transcript (evals). exchanges: [[user, reply], ...]."""
        self.history = [{"role": "user", "content": OPENING}, {"role": "assistant", "content": opening}]
        self.convo = [(0, self.name, opening)]
        for i, (u, s) in enumerate(exchanges, 1):
            self.history += [{"role": "user", "content": u}, {"role": "assistant", "content": s}]
            self.convo += [(i, "User", u), (i, self.name, s)]
        self.turn = len(exchanges)

    def _ask_persona(self, extra=()):
        """The persona on the kept history plus what is sent only this once (see _cached)."""
        raw, stop = call_full(PERSONA_MODEL, self.system(), _cached(self.history, extra), CAPS["persona"])
        public = PRIVATE.sub("", raw).strip() or "(No reply came. Say that again?)"
        return raw, public, stop == "max_tokens"

    def open(self):
        self.history.append({"role": "user", "content": OPENING})
        raw, public, tr = self._ask_persona()
        self.history.append({"role": "assistant", "content": raw})
        self.convo.append((0, self.name, public))
        if tr:
            self.truncs.append(0)
        return public

    def persona_content(self, user, reader, notes=None, hard=False):
        return composer.turn(self.pack, user, reader, claims_block, notes, hard)

    def note_overrule(self, turn, reason, after_notes):
        self.overrules.append((turn, reason))
        print(f"[OVERRULE turn {turn}{'' if after_notes else ' (no notes were sent)'}: {reason}]", file=sys.stderr)
        revs = sum(a["verdict"] == "REVISE" for e in self.log for a in e["attempts"])
        if revs >= 3 and len(self.overrules) / revs >= 0.5:
            print(f"[WARNING: {len(self.overrules)} overrules vs {revs} critic revisions: "
                  "agreeableness may be creeping back]", file=sys.stderr)

    def collect_critic(self, wait=None):
        """Takes in the background checks of the last turn (reader, guard, critic). wait: seconds at most, for all of
        them (None: until they finish, as evals want); a check still running after that is dropped."""
        with self._flock:
            deadline = None if wait is None else time.monotonic() + wait
            self._settle(deadline, drop=True)
            return self._collect_critic(deadline)

    @staticmethod
    def _left(deadline):
        return None if deadline is None else max(0.0, deadline - time.monotonic())

    def _collect_critic(self, deadline=None):
        if self.pending_critic:
            entry, fut = self.pending_critic
            self.pending_critic = None
            try:
                review = fut.result(timeout=self._left(deadline))
            except FutureTimeout:
                entry["critic_late"] = True
                self.next_notes = (None, False)
                return self.next_notes
            entry["attempts"] = [{"draft": entry["sent"], "overrule": None, **review}]
            self.next_notes = (review["text"], review["hard"]) if review["verdict"] == "REVISE" else (None, False)
        return self.next_notes

    def _settle(self, deadline=None, drop=True):
        """Takes in the last turn's reader and guard. Finished ones are applied; one still running at the deadline is
        dropped if `drop` (a dropped reader keeps the earlier claims; a dropped guard counts as no misuse), else
        left for later."""
        bg = self.pending_bg
        if not bg:
            return
        for key in ("guard", "reader"):
            f = bg.get(key)
            if f is None:
                continue
            try:
                res = f.result(timeout=self._left(deadline) if drop else 0)
            except FutureTimeout:
                if drop:
                    bg[key] = None
                    bg["entry"][key + "_late"] = True
                continue
            except Exception:
                res = None
            bg[key] = None
            (self._apply_guard if key == "guard" else self._apply_reader)(bg, res)
        if bg.get("guard") is None and bg.get("reader") is None:
            self.pending_bg = None

    def _apply_guard(self, bg, guard):
        if not guard:
            return
        reviewed = guard.pop("reviewed", None)
        bg["entry"]["guard"] = guard                  # yes/no and kind only; the text stays in this session
        if guard["misuse"]:
            self.strike(bg["user"], self.carry, reviewed)

    def _apply_reader(self, bg, reader):
        entry = bg["entry"]
        if not reader:
            entry["reader_ok"] = False
            return
        entry.update(reader_ok=reader["ok"],
                     focus=next((c["text"] for c in reader["claims"] if c["id"] == reader["focus"]), None))
        self.claims, self.focus = reader["claims"], reader["focus"]
        self.thread = reader.get("thread", "")
        said = [t for _, who, t in self.convo if who == "User"]
        turn = entry["turn"]
        gap = turn - self.tension_at
        if (self.pack.has("tension") and not self.pending_tension and gap >= TENSION_GAP
                and verified_tension(reader.get("tension", []), said)):
            self.tension_at = turn
            entry["tension_check"] = "signal"
            self.pending_tension = pool.submit(run_tension, self.pack, self.convo[:])

    def respond_stream(self, user):
        """One turn, streamed. If the persona can't be reached, raises RuntimeError and nothing changes."""
        user = (user or "").strip() or "(sends an empty message)"   # model APIs reject empty turns
        self.explains = 0
        turn = self.turn + 1
        t0 = time.monotonic()
        notes, hard = self.collect_critic(BG_WAIT)      # the last turn's checks: never waits long for them
        self.next_notes = (None, False)
        if self.closed:                                  # the last message was the final strike
            entry = {"turn": turn, "attempts": [], "outcome": "closed for misuse", "notes_sent": False,
                     "tension_sent": False, **self.carry}
            entry.setdefault("closed", True)
            entry.setdefault("warning", (self.pack.meta.get("guard") or {}).get(
                "closed", "This conversation has been closed for misuse."))
            self.carry = {}
            self.log.append(entry)
            return
        convo_before = self.convo[:]
        f_read = pool.submit(run_reader, self.pack, self.claims, self.focus, convo_before, user,
                             self.principles)
        f_guard = pool.submit(run_guard_and_review, self.pack, convo_before, user, list(self.flagged),
                              int((self.pack.meta.get("guard") or {}).get("strikes", 3)))
        if self.pending_tension and self.pending_tension.done():     # never waits: a late check lands a turn later
            self.tension, self.pending_tension = self.pending_tension.result(), None
        known = {"claims": self.claims, "focus": self.focus, "thread": self.thread,
                 "tension": self.tension}
        if self.tension:
            entry_tension, self.tension = True, ""
        else:
            entry_tension = False
        entry = {"turn": turn, "attempts": [], "outcome": "", "notes_sent": bool(notes), "tension_sent": entry_tension}
        carry = self.carry
        timing = entry["timing_ms"] = {}
        stream = PersonaStream(self.system(), _cached(self.history, [
            {"role": "user", "content": self.persona_content(user, known, notes, hard)}]))
        filt = StreamFilter()

        def first(chunks):
            for c in chunks:
                timing.setdefault("first_words", int((time.monotonic() - t0) * 1000))
                yield c
        try:
            for delta in stream:
                yield from first(filt.feed(delta))
            yield from first(filt.finish())
        except RuntimeError:
            if entry_tension:
                self.tension = known["tension"]
            raise
        raw, public, tr = stream.raw, filt.visible.strip(), stream.stop == "max_tokens"
        if not public:
            public = "(No reply came. Say that again?)"
            yield public
        if filt.dropped:
            entry["ledger_dropped"] = filt.dropped
        if PROMISE_NEEDS_NOTE.search(public) and not any(k == "NOTE" for k, _ in PRIVATE.findall(raw)):
            raw += "\nNOTE: " + " ".join(user.split())     # one line: a NOTE ends at the line's end
            entry["ledger_auto_note"] = True
        patterns, line = self.pack.crisis()
        if line and any(p.search(user) for p in patterns) and line not in public:
            public += "\n\n" + line
            raw += "\n\n" + line
            entry["outcome"] = "crisis line added by code"
            yield "\n\n" + line
        timing["done"] = int((time.monotonic() - t0) * 1000)

        entry.update(carry)                             # a warning found after the last reply comes with this one
        self.carry = {}
        self.turn = turn
        if tr:
            self.truncs.append(turn)
        for kind, val in PRIVATE.findall(raw):
            if kind == "NOTE":
                self.kept.append(val)
                self.ledger.append((turn, "NOTE", val))
            elif kind == "NOMINATE":
                self.nominations.append(val)
            elif kind == "OVERRULE":
                entry["overrule"] = val
                self.note_overrule(turn, val, bool(notes))
        self.history += [{"role": "user", "content": user}, {"role": "assistant", "content": raw}]
        self.convo += [(turn, "User", user), (turn, self.name, public)]
        entry["sent"] = public
        self.log.append(entry)
        notes_now = [v for k, v in PRIVATE.findall(raw) if k == "NOTE"]
        self.pending_bg = {"entry": entry, "user": user, "reader": f_read, "guard": f_guard}
        self.pending_critic = (entry, pool.submit(_critic_after_reader, f_read, known, self.pack, convo_before, user,
                                                  public, notes_now, self.context, self.lessons))
        if self.pack.has("tension") and not self.pending_tension and turn - self.tension_at >= TENSION_EVERY:
            self.tension_at = turn                     # on the reader's signal, earlier: see _apply_reader
            entry["tension_check"] = "scheduled"
            self.pending_tension = pool.submit(run_tension, self.pack, self.convo[:])

    # ------------------------------------------------------------ snapshot, to survive a restart
    # Everything a dialogue needs to continue, as plain JSON. The pack and the character's own experience are not
    # in it: they are the server's, and the caller checks the pack is the same one (server/resume.py).
    SNAPSHOT_VERSION = 1
    _FIELDS = ("history", "convo", "turn", "claims", "focus", "thread", "kept", "ledger", "log",
               "nominations", "truncs", "overrules", "next_notes", "started", "explains", "flagged", "closed",
               "tension_at", "tension", "user", "carry")

    def snapshot(self):
        """Background checks still running aren't waited for. A finished one is taken in, exactly as the next turn
        would. An unfinished critic is left out (after a restart, one turn goes without its notes); an unfinished
        tension check is rescheduled for the next turn."""
        with self._flock:
            self._settle(drop=False)                   # finished reader and guard only; never waits
            if self.pending_critic and self.pending_critic[1].done():
                self._collect_critic()
            state = {k: getattr(self, k) for k in self._FIELDS}
            if self.pending_tension:
                if self.pending_tension.done():
                    state["tension"] = self.pending_tension.result() or self.tension
                else:
                    state["tension_at"] = self.turn - TENSION_EVERY
            state["summed_at"] = getattr(self, "summed_at", None)
            return json.loads(json.dumps({"v": self.SNAPSHOT_VERSION, **state}, ensure_ascii=False))

    @classmethod
    def restore(cls, pack, own_experience, state):
        """The session a snapshot describes. ValueError if the snapshot isn't one this version understands."""
        if not isinstance(state, dict) or state.get("v") != cls.SNAPSHOT_VERSION:
            raise ValueError("unknown snapshot version")
        s = cls(pack, own_experience, state.get("user"))
        for k in cls._FIELDS:
            if k != "user" and k in state:
                setattr(s, k, state[k])
        s.convo = [tuple(x) for x in s.convo]
        s.ledger = [tuple(x) for x in s.ledger]
        s.overrules = [tuple(x) for x in s.overrules]
        s.next_notes = tuple(s.next_notes or (None, False))
        if state.get("summed_at") is not None:
            s.summed_at = state["summed_at"]
        return s

    def strike(self, user, entry, reviewed=None):
        """A flagged message: a warning each time; at the last strike a stronger model reviews them all.
        If it agrees, the conversation is closed; if not, the strikes are cleared. reviewed: the review's verdict,
        if it already ran in the background (None: run it now)."""
        cfg = self.pack.meta.get("guard") or {}
        self.flagged.append(user)
        n, limit = len(self.flagged), int(cfg.get("strikes", 3))
        if n < limit:
            entry["warning"] = cfg.get("warning", "This looks like misuse of the service.") + f" ({n} of {limit})"
        elif reviewed if reviewed is not None else run_review(self.pack, self.flagged):
            self.closed = True
            entry["warning"], entry["closed"] = cfg.get("closed", "This conversation has been closed for misuse."), True
        else:
            self.flagged = []

    def respond(self, user):
        return "".join(self.respond_stream(user)).strip()

    def summary(self):
        """Sums up so far. Once per exchange: pressed again before the person writes, returns None."""
        if getattr(self, "summed_at", None) == self.turn:
            return None
        self.summed_at = self.turn
        req = {"role": "user", "content": self.pack.text("summary_request") if self.pack.has("summary_request")
               else "(Sum up so far, briefly.)"}
        raw, public, _ = self._ask_persona([req])
        self.history += [req, {"role": "assistant", "content": raw}]   # so "Explain" explains the summary
        self.explains = 0
        return public

    def explain(self):
        """Says the last reply again, differently, one level deeper with each press in a row, when the
        character has an "explain_request" prompt. Kept in the history, so the next reply knows what was said.
        At most MAX_EXPLAIN presses in a row; the count resets when the person writes."""
        if not self.pack.has("explain_request") or len(self.history) < 2 or self.explains >= MAX_EXPLAIN:
            return None
        self.explains += 1
        req = {"role": "user", "content": self.pack.text("explain_request") + f"\n(Pressed {self.explains} time(s) in a row.)"}
        raw, public, _ = self._ask_persona([req])
        self.history += [req, {"role": "assistant", "content": raw}]
        return public

    def can_explain(self):
        return self.pack.has("explain_request") and self.explains < MAX_EXPLAIN

    def user_messages(self):
        return [t for _, w, t in self.convo if w == "User"]

    def exchanges(self):
        """This session's exchanges, as experience material (one unit each)."""
        users = {t: txt for t, w, txt in self.convo if w == "User"}
        return [(f"User: {users[t]}\n{self.name}: {txt}", 1) for t, w, txt in self.convo if w == self.name and t in users]

    def takeaway(self):
        """Today's page, from what they asked to keep."""
        if not self.kept or not self.pack.has("takeaway"):
            return None
        text = ask(EXPERIENCE_MODEL, self.pack.text("takeaway"),
                   "NOTES:\n" + "\n".join(f"- {n}" for n in self.kept) +
                   "\n\nEVERYTHING THEY WROTE:\n" + "\n".join(self.user_messages()), CAPS["takeaway"]).strip()
        return None if text == "NOTHING" else text

    def updated_user(self, today=None):
        """The user's experience with this dialogue added. None if they keep none. All or nothing: if a model call
        fails (RuntimeError), self.user is left exactly as it was, so the update can be tried again."""
        if not self.user:
            return None
        today = (today or date.today()).isoformat()

        def asker(system, text):
            return ask(EXPERIENCE_MODEL, system, text, CAPS["experience"])
        user = copy.deepcopy(self.user)
        exp = user.setdefault("experience", {})
        material = self.exchanges()
        for kind in ("diary", "relationship"):
            if kind not in self.pack.experience_kinds():
                continue
            rec = X.validate(exp.get(kind), kind)
            rules = self.pack.rules(kind)
            if kind == "diary" and self.kept:
                X.add_direct(rec, self.kept, rules, asker, today)   # what they asked to keep
            X.add_material(rec, material, rules, asker, today)
            exp[kind] = rec
        self.user = user
        return user

    def harness_log(self):
        return "\n".join(
            f"turn {e['turn']}: critic={[a['verdict'] + (' HARD' if a['hard'] else '') for a in e['attempts']]}, "
            f"overrule={e.get('overrule') or '-'}, outcome={e['outcome'] or '-'}" for e in self.log)

    def placeholder(self):
        """Lessons for training, no personal information; the user sees this exact text and decides.
        Returns {"text", "exchanges"} or None. Code drops lines copying 5+ of the user's words."""
        if self.turn < 2 or not self.pack.has("placeholder"):
            return None
        self.collect_critic()
        msg = f"DIALOGUE:\n{transcript(self.convo, 200)}\n\nHARNESS LOG:\n{self.harness_log()}"
        text = ask(PERSONA_MODEL, self.pack.text("placeholder"), msg, CAPS["placeholder"]).strip()
        if leaks(text, self.user_messages()):
            text = ask(PERSONA_MODEL, self.pack.text("placeholder"),
                       msg + "\n\nYour last draft quoted the person. Never quote them; invent examples.", CAPS["placeholder"]).strip()
            text = "\n".join(l for l in text.splitlines() if not leaks(l, self.user_messages()))
        if not text or text == "NOTHING":
            return None
        return {"text": text, "exchanges": self.turn}


def _ngrams(text, n=5):
    words = re.findall(r"\w+", text.lower())
    return {tuple(words[i:i + n]) for i in range(len(words) - n + 1)}


def leaks(text, user_messages):
    theirs = set().union(*(_ngrams(m) for m in user_messages)) if user_messages else set()
    return bool(_ngrams(text) & theirs)
