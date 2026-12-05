"""Pins the web page's own files, so a published page can't be swapped silently.

  python tools/hash_web.py            # print the page's manifest hash
  python tools/hash_web.py --write    # also write Subresource Integrity hashes into every page

With --write, each page refuses to run any script or stylesheet that differs from this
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
    if write:
        def pin(m):
            tag, attr, name = m.group(1), m.group(2), m.group(3)
            rest = re.sub(r'\s+integrity="[^"]*"', "", m.group(4))
            return f'<{tag} {attr}="{name}" integrity="{sri(os.path.join(web, name))}"{rest}>'
        for page in sorted(n for n in os.listdir(web) if n.endswith(".html")):     # every page: index, signin, read
            path = os.path.join(web, page)
            html = re.sub(r'<(script|link) (src|href)="([\w.-]+\.(?:js|css))"([^>]*)>', pin, open(path, encoding="utf-8").read())
            open(path, "w", encoding="utf-8").write(html)
    h = hashlib.sha256()
    for name in sorted(os.listdir(web)):
        h.update(name.encode() + b"\0" + hashlib.sha256(open(os.path.join(web, name), "rb").read()).digest())
    print(f"web manifest sha256: {h.hexdigest()}")


if __name__ == "__main__":
    main(sys.argv[2] if len(sys.argv) > 2 and sys.argv[1] == "--dir" else WEB)
