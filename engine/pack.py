"""A pack: the private SELF and EXPERIENCE rules the engine runs. The engine itself knows nothing about
any particular character; everything specific arrives as a pack.

On disk a pack is a folder: pack.json plus any number of .md prompt files. Over the wire (host ->
enclave) it's the same thing as one JSON object: {"meta": <pack.json>, "prompts": {name: text}}.

pack.json:
  {
    "version": "...",
    "mode": {"channel": "by text", "length": "two to five sentences...", "max_words": 100},
    "self": ["identity", "character", ...],        prompt names that make up the SELF (who the character is)
    "experience": {kind: {rules, see experience.py}},   how each kind of EXPERIENCE is built
    "crisis": {"patterns": [regex, ...], "line": "..."}
  }
Prompt files may use {{channel}}, {{length}}, {{max_words}} and {{name}} for any other prompt (one
level deep), e.g. a critic prompt that embeds {{character}}.
"""
import hashlib
import json
import os
import re

_VAR = re.compile(r"\{\{(\w+)\}\}")


class PackError(Exception):
    pass


class Pack:
    def __init__(self, data):
        if not isinstance(data, dict) or "meta" not in data or "prompts" not in data:
            raise PackError("a pack needs 'meta' and 'prompts'")
        self.meta, self.prompts = data["meta"], dict(data["prompts"])
        missing = [n for n in self.meta.get("self", []) if n not in self.prompts]
        if missing:
            raise PackError(f"self prompts missing: {missing}")

    @classmethod
    def from_dir(cls, path):
        try:
            with open(os.path.join(path, "pack.json"), encoding="utf-8") as f:
                meta = json.load(f)
        except (OSError, ValueError) as e:
            raise PackError(f"can't read {path}/pack.json: {e}")
        prompts = {}
        for root, _, files in os.walk(path):
            for name in files:
                if name.endswith(".md"):
                    with open(os.path.join(root, name), encoding="utf-8") as f:
                        prompts[name[:-3]] = f.read().strip()
        return cls({"meta": meta, "prompts": prompts})

    def to_dict(self):
        return {"meta": self.meta, "prompts": self.prompts}

    def fingerprint(self):
        """SHA-256 (hex) of the pack's canonical form: its wire JSON with sorted keys, no spaces, UTF-8.
        The enclave binds it into its attestation, so whoever holds the pack can check that it is the one in use."""
        canon = json.dumps(self.to_dict(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return hashlib.sha256(canon.encode("utf-8")).hexdigest()

    @property
    def version(self):
        return self.meta.get("version", "unversioned")

    @property
    def max_words(self):
        return int(self.meta.get("mode", {}).get("max_words", 100))

    def has(self, name):
        return name in self.prompts

    def text(self, name, _depth=0):
        if name not in self.prompts:
            raise PackError(f"prompt '{name}' not in pack")
        mode = {k: str(v) for k, v in self.meta.get("mode", {}).items()}

        def fill(m):
            key = m.group(1)
            if key in mode:
                return mode[key]
            if key in self.prompts and _depth < 1:
                return self.text(key, _depth + 1)
            return m.group(0)
        return _VAR.sub(fill, self.prompts[name])

    def self_text(self):
        """The SELF: who the character is, as one text."""
        return "\n\n".join(self.text(n) for n in self.meta.get("self", []))

    def rules(self, kind):
        """How one kind of experience is built, with "@name" prompt references resolved to their text."""
        r = self.meta.get("experience", {}).get(kind)
        if not r:
            raise PackError(f"no experience rules for '{kind}'")
        r = dict(r)
        r["prompts"] = {k: self.text(v[1:]) if isinstance(v, str) and v.startswith("@") else v
                        for k, v in r.get("prompts", {}).items()}
        return r

    def experience_kinds(self):
        return list(self.meta.get("experience", {}))

    def crisis(self):
        c = self.meta.get("crisis") or {}
        return [re.compile(p, re.I) for p in c.get("patterns", [])], c.get("line", "")


def fallback():
    """Used when no pack has arrived: the engine can only say it's resting."""
    return Pack({"meta": {"version": "fallback", "self": ["fallback"], "experience": {}},
                 "prompts": {"fallback": "You are resting and can't talk right now. Whatever is said, reply only: "
                                         "\"I'm resting just now. Please come back a little later.\""}})
