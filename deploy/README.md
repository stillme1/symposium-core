# The enclave: what it proves, how to build it, how to verify it

What users get: a chat page that checks, cryptographically, that the server runs exactly this open-source code inside an AWS Nitro Enclave, and that the people running it can't read their dialogues.

```
browser (page from GitHub Pages, files hash-pinned)
   │ HTTPS, messages end-to-end encrypted to the enclave's key
   ▼
EC2 parent instance: TLS + host relay (operator's, not published)   ← sees only ciphertext and metadata
   │ vsock
   ▼
Nitro Enclave: server/enclave.py + engine/   ← no disk, no network card, no operator access
   │ vsock → vsock-proxy (allowlist: api.anthropic.com, api.deepgram.com), TLS from inside the enclave
   ▼
Claude API (and Deepgram, for voice tokens)
```

## What it proves, and what it doesn't

Proves:
- The server runs the image with the published hash (PCR0), in production mode (no debug console). AWS hardware signs this.
- Messages are encrypted in the browser to a key generated inside that enclave. The host relays ciphertext only.
- The enclave reaches nothing but the Anthropic and Deepgram APIs (`server/netutil.py`, `deploy/vsock-proxy.yaml`), over TLS it verifies itself.
- A user's sealed notebook needs two keys to open: one derived in their browser from their name and passphrase (Argon2id, then HKDF; `web/crypto.js`), and the master key the host hands to the enclave (`server/vault.py`). The operator stores the sealed file and holds the master key, but never gets the user's key. The file is stored under an id derived separately from the same name and passphrase, so the operator can't tell whether a name has a notebook.
- Which private instructions (the pack) the enclave runs: their SHA-256 is in the signed document's `user_data` (`{"packs": {character id: sha256}}`, one per character; `Pack.fingerprint()` in `engine/pack.py`), shown by the page and by `tools/verify_attestation.py`.

Doesn't prove:
- **Anthropic processes the dialogues.** Turn on zero data retention for the API key and say so to users.
- **Voice goes to Deepgram directly from the browser**: the user's audio, the AI's replies when read aloud, and the user's IP address.
- **Metadata is visible to the operator**: IP addresses, connection times, message sizes.
- **Passphrases can't be guessed offline.** The operator holds the master key and the sealed files, so it can try names and passphrases against them. Argon2id (64 MiB, 3 passes) and the 12-character minimum make each guess expensive; a weak passphrase still falls.
- **What the private instructions say.** The fingerprint commits to them; it doesn't reveal or judge them.
- **AWS is honest.** Its hardware and signing key are the root of the proof.
- **Training texts** a user chooses to give are readable by the operator. They see the exact text first; the enclave releases exactly that text, once, over the encrypted channel.

## Build the enclave image, reproducibly

On any x86-64 Linux machine with Docker (no enclave hardware needed to build):
```bash
git clone https://github.com/stillme1/symposium-core src && cd src
git checkout <release commit>
enclave/build.sh out          # behind a TLS-intercepting proxy: PIP_CERT=<CA bundle> enclave/build.sh out
```
It prints `PCR0`. That hash is the whole proof: the page accepts only the PCR0s listed in `web/config.js` → `expectedPcr0`, committed to this repository.

What is pinned: the base image (by digest), the wheels (by hash, `--require-hashes`), the code (by commit), buildx and BuildKit (by version and digest), every timestamp (`SOURCE_DATE_EPOCH=0`, with BuildKit's `rewrite-timestamp`; no provenance or SBOM metadata), and nitro-cli with its kernel blobs (through the Amazon Linux image digest, which locks dnf to one release). The server builds with the same script (`setup_enclave.sh` in the operator's deploy), and the public workflow `.github/workflows/enclave.yml` builds twice on separate runners and checks both PCR0s match.

Where reproducibility stands: three Docker builds (two in place, one from a copy with fresh file times) gave the identical image digest. The EIF step (nitro-cli) has not been run twice yet; the public workflow does that, and comparing its PCR0 with the server's is the cross-machine test. Until they match, the server's own copy of the page accepts the server's PCR0 (`setup_enclave.sh` says so), and the GitHub Pages copy verifies the server only once that PCR0 is committed. A proof nobody can reproduce is only a claim.

The character (self, experience rules, helper prompts) is **not** in the image: it's a private pack the host hands over at runtime, so changing it doesn't change the hash. Changing the engine does. Never run the enclave with `--debug-mode`: debug enclaves expose a console and attest with zeroed PCRs, so browsers refuse them.

## The page

`web/` is pinned with `python tools/hash_web.py --write`: it writes Subresource Integrity hashes into `index.html`, so the page won't run altered scripts, and prints the **web manifest hash**. `.github/workflows/pages.yml` publishes `web/` to GitHub Pages on every push to main (and fails if the hashes are stale), so the page users load is the committed one, and any change to it is public. The page talks to the server named in `web/config.js` (`apiBase`) cross-origin; the server accepts only listed origins. The server can still serve a copy of the page as a fallback; that copy says it came from the server.

## How anyone can check it

```bash
python tools/verify_attestation.py https://<server> <published PCR0>
```
To be sure the PCR0 really is this code, build it yourself (above) and compare. The page does the same check in the browser on every visit, and shows the result in its badge. Dev mode (a stand-in process with a dev-signed attestation) proves nothing: the page says "Dev mode: NOT private", and a dev document never verifies against the AWS root.
