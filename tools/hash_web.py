"""Pins the web page's own files, so a published page can't be swapped silently.

  python tools/hash_web.py            # print the page's manifest hash
  python tools/hash_web.py --write    # also write Subresource Integrity hashes into index.html

With --write, index.html refuses to run any script or stylesheet that differs from this
commit. Publish the manifest hash with each release; anyone can recompute it from the repo
and compare it with what their browser downloaded.
"""
import base64
import hashlib
import os
import re
import sys

WEB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web")


def sri(path):
    return "sha384-" + base64.b64encode(hashlib.sha384(open(path, "rb").read()).digest()).decode()


def main(web=WEB, write="--write" in sys.argv):
    idx = os.path.join(web, "index.html")
    html = open(idx, encoding="utf-8").read()
    if write:
        def pin(m):
            tag, attr, name = m.group(1), m.group(2), m.group(3)
            rest = re.sub(r'\s+integrity="[^"]*"', "", m.group(4))
            return f'<{tag} {attr}="{name}" integrity="{sri(os.path.join(web, name))}"{rest}>'
        html = re.sub(r'<(script|link) (src|href)="([\w.-]+\.(?:js|css))"([^>]*)>', pin, html)
        open(idx, "w", encoding="utf-8").write(html)
    # Every file, by its path under web/ ("fonts/x.woff2"); a page with no folders hashes as it always did.
    files = sorted(os.path.relpath(os.path.join(d, f), web).replace(os.sep, "/") for d, _, fs in os.walk(web) for f in fs)
    h = hashlib.sha256()
    for name in files:
        h.update(name.encode() + b"\0" + hashlib.sha256(open(os.path.join(web, name), "rb").read()).digest())
    print(f"web manifest sha256: {h.hexdigest()}")


if __name__ == "__main__":
    main(sys.argv[2] if len(sys.argv) > 2 and sys.argv[1] == "--dir" else WEB)
