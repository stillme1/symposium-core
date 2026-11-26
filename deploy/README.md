# The enclave: what it proves, how to build it, how to verify it

What users get: a chat page that checks, cryptographically, that the server runs exactly this open-source code inside an AWS Nitro Enclave, and that the people running it can't read their dialogues.

```
browser (page pinned to a release, hashes published)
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
- A user's sealed experience needs two keys to open: one derived from their passphrase in their browser, and the master key the host hands to the enclave (`server/vault.py`). The operator stores the sealed file and holds the master key, but never gets the user's key, so can't open it.

Doesn't prove:
- **Anthropic processes the dialogues.** Turn on zero data retention for the API key and say so to users.
- **Voice goes to Deepgram directly from the browser**: the user's audio, the AI's replies when read aloud, and the user's IP address.
- **Metadata is visible to the operator**: IP addresses, connection times, message sizes.
- **The page itself is honest.** It must be served from somewhere that can't be silently changed, and its hash published (below).
- **Placeholders and training texts** a user chooses to send are readable by the operator. They see the exact text first.

## Build the enclave image, reproducibly

On an instance with the Nitro Enclaves CLI and Docker:
```bash
git clone https://github.com/stillme1/symposium-core src && cd src
git checkout <release commit>
export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
docker buildx build --no-cache --provenance=false --sbom=false -f enclave/Dockerfile \
  --output type=docker,name=midwife-enclave:release,rewrite-timestamp=true .
# behind a TLS-intercepting proxy, add: --secret id=pip_cert,src=<proxy CA bundle>
nitro-cli build-enclave --docker-uri midwife-enclave:release --output-file midwife.eif
```
`build-enclave` prints `PCR0`. That hash is the whole proof: it is published with each release and listed in `web/config.js` → `expectedPcr0`.

Everything that goes into the image is pinned (base image by digest, wheels by hash, code by commit). Two clean builds of the Docker image on the same machine gave the identical image ID (tested). `--provenance=false` matters: BuildKit's provenance metadata records the build time. Whether `nitro-cli` then gives the same PCR0 on different machines is not yet tested: build on two machines and compare the PCR0s before relying on it. A proof nobody can reproduce is only a claim.

The character (self, experience rules, helper prompts) is **not** in the image: it's a private pack the host hands over at runtime, so changing it doesn't change the hash. Changing the engine does. Never run the enclave with `--debug-mode`: debug enclaves expose a console and attest with zeroed PCRs, so browsers refuse them.

## The page

`web/` is pinned with `python tools/hash_web.py --write`: it writes Subresource Integrity hashes into `index.html`, so the page won't run altered scripts, and prints the **web manifest hash**, published with the release. Serve `web/` from a static host whose content is tied to the commit (e.g. GitHub Pages at the release commit).

## How anyone can check it

```bash
python tools/verify_attestation.py https://<server> <published PCR0>
```
To be sure the PCR0 really is this code, build it yourself (above) and compare. The page does the same check in the browser on every visit, and shows the result in its badge. Dev mode (a stand-in process with a dev-signed attestation) proves nothing: the page says "Dev mode: NOT private", and a dev document never verifies against the AWS root.
