"""Checks that every build the page accepts (web/config.js "builds": {pcr0, commit}) was reproduced by the public
CI from that commit. The page is published only if it passes (.github/workflows/pages.yml).

How: the enclave workflow (.github/workflows/enclave.yml) builds the image twice, on separate runners, and only if
both PCR0s match does it attest the file pcr0.txt ("<PCR0>\\n") with GitHub's build provenance: a statement signed by
Sigstore for that workflow, naming the repository and the commit it ran on. This script asks GitHub for that
attestation (`gh attestation verify`) and requires that it was made by enclave.yml in this repository, on a
GitHub-hosted runner, from exactly the listed commit. Neither the operators nor anyone else can produce one without
the public workflow building that commit.

  python3 tools/verify_builds.py --list        print the listed builds (no network)
  GH_TOKEN=... python3 tools/verify_builds.py [owner/repo]    verify each one (needs the gh CLI)
"""
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ENTRY = re.compile(r"""\{\s*pcr0:\s*["']([0-9a-fA-F]{96})["']\s*,\s*commit:\s*["']([0-9a-f]{40})["']\s*,?\s*\}""")


def builds(path=os.path.join(ROOT, "web", "config.js")):
    """[(pcr0, commit)] from config.js. Raises ValueError if the list holds anything this can't read."""
    text = open(path, encoding="utf-8").read()
    m = re.search(r"\bbuilds:\s*\[(.*?)\]", text, re.S)
    if not m:
        raise ValueError("web/config.js has no builds: [...] list")
    body = re.sub(r"//[^\n]*", "", m.group(1))
    found = ENTRY.findall(body)
    if ENTRY.sub("", body).replace(",", "").strip():
        raise ValueError("web/config.js builds: every entry must be { pcr0: \"<96 hex>\", commit: \"<40 hex>\" }")
    return [(p.lower(), c) for p, c in found]


def verify(pcr0, commit, repo):
    with tempfile.TemporaryDirectory() as d:
        f = os.path.join(d, "pcr0.txt")
        with open(f, "w") as out:
            out.write(pcr0 + "\n")                     # exactly what enclave/build.sh writes
        r = subprocess.run(["gh", "attestation", "verify", f, "--repo", repo,
                            "--signer-workflow", f"{repo}/.github/workflows/enclave.yml",
                            "--source-digest", commit, "--deny-self-hosted-runners"],
                           capture_output=True, text=True)
    return r.returncode == 0, (r.stdout + r.stderr).strip()


def main():
    listed = builds()
    if "--list" in sys.argv:
        for p, c in listed:
            print(f"{p} {c}")
        return
    repo = next((a for a in sys.argv[1:] if "/" in a), os.getenv("GITHUB_REPOSITORY", "stillme1/symposium-core"))
    bad = 0
    for p, c in listed:
        ok, why = verify(p, c, repo)
        print(f"{'ok  ' if ok else 'FAIL'} PCR0 {p[:16]}… from {c[:12]}" + ("" if ok else f"\n{why}"))
        bad += not ok
    print(f"{len(listed) - bad} of {len(listed)} listed builds reproduced and attested by the public CI.")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()
