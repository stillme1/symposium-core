"""Verify, from anywhere, that a Midwife server is the published enclave build.

  python tools/verify_attestation.py https://midwife.example.com <expected PCR0> [<PCR0> ...]

Checks: the document is signed by a certificate chain from the AWS Nitro root (pinned by
SHA-256), the signature is valid, the nonce is ours (fresh), and PCR0 equals a hash you got by
building the open-source code yourself (see deploy/README.md). If all hold, the server you
talk to runs exactly that code, and the operator can't read what you send to its key. It also
prints the fingerprint of the private instructions the enclave says it runs, signed with the rest.
"""
import base64
import json
import os
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from server import attestation as A  # noqa: E402


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    url, pcrs = sys.argv[1].rstrip("/"), sys.argv[2:]
    nonce = os.urandom(32)
    req = urllib.request.Request(url + "/api/hello", data=json.dumps({"nonce": base64.b64encode(nonce).decode()}).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        res = json.load(r)
    root = res.get("dev_root_sha256") if os.getenv("ALLOW_DEV") == "1" and res.get("dev") else A.AWS_ROOT_SHA256
    try:
        p = A.verify(base64.b64decode(res["attestation"]), pcrs, nonce, root)
    except A.VerifyError as e:
        sys.exit(f"NOT VERIFIED: {e}")
    try:
        packs = json.loads(p.get("user_data") or b"{}").get("packs") or {}
        pack = "".join(f"\n    {c}: {sha}" for c, sha in packs.items()) or " none loaded"
    except (ValueError, AttributeError):
        pack = " not reported"
    print(f"VERIFIED{' (DEV MODE: not a real enclave)' if res.get('dev') else ''}\n"
          f"  PCR0       {p['pcrs'][0].hex()}\n  module     {p['module_id']}\n"
          f"  public key {p['public_key'].hex()[:32]}... (messages are encrypted to this key)\n"
          f"  instructions fingerprints (SHA-256 of each character's private pack; engine/pack.py):{pack}")


if __name__ == "__main__":
    main()
