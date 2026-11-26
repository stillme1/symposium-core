# Symposium core: can the people running it read your chat?

**Short answer: no.** This is the code that runs the conversations on Symposium (Midwife and other characters). It is built so that the people who run the service cannot read what you write. You don't have to take our word for it: your browser checks it every time, and you can check it yourself.

## How it works, in plain words

- **A sealed room.** Your conversation runs inside a sealed part of an Amazon server, called an *enclave*. Once it starts, nobody can look inside: not us, not the engineers who manage the server, not anyone with the passwords. There is no screen, no login and no way to copy what's inside.
- **Locked before it leaves your device.** Your messages are locked on your own phone or computer with a key that exists only inside that sealed room. Our server only carries locked boxes it cannot open.
- **Your browser checks the room.** When the page opens, the sealed room shows your browser a certificate signed by Amazon's hardware, stating exactly which program is running inside. Your browser checks the signature and compares the program's fingerprint with the published one. If anything doesn't match, the badge turns red and tells you not to talk.
- **Your notebook is yours.** If you choose to be remembered, your notebook is sealed with your passphrase. We store a locked file we cannot open. Lose the passphrase and it's gone; delete it and it's gone.

**What it does not hide:**
- To answer you, the sealed room sends your words to the company that makes the AI model (Anthropic), over an encrypted connection.
- If you use voice, your browser talks to a speech company (Deepgram) directly: it receives your spoken audio, and the AI's replies whenever they are read aloud. Because your browser connects to it directly, Deepgram also sees your IP address.
- Anthropic and Deepgram are separate companies with their own data policies.
- The people running the service can't read your messages, but they can see metadata: your IP address, when you connect, and how large your messages are.

## Check it yourself with an AI

You don't need to read code. Copy the prompt below into Claude (or another AI assistant that can read GitHub), and it will read this code and tell you what it finds.

```
Please audit the open-source code at https://github.com/stillme1/symposium-core for me. I'm not technical.
I want to know: can the people who run this service read my chat messages or my saved notebook?
Look at least at web/attest.js and web/crypto.js (what my browser checks and how it encrypts), server/enclave.py
(what runs inside the sealed enclave), enclave/Dockerfile (what goes into the enclave), deploy/vsock-proxy.yaml
(where the enclave can send data), web/app.js (what the browser sends to the voice company directly), and llm.py
(which outside companies receive my words). The operator's relay server is not published: assume it is hostile.
Explain in plain language: what the operators can and cannot see, what third parties receive, and what I would
still have to trust. Be honest about any weaknesses you find.
```

## For developers

This repository holds only what the privacy claim rests on: the code that runs inside the enclave, the page that
checks it, and the tools to verify both. Everything else (the operator's relay, storage, deployment scripts, the
local runner and the tests) is private, and the claim doesn't depend on it: the relay only ever handles ciphertext,
sealed files it can't open, and texts a user explicitly chose to send (they see them first).

## What's here
- `engine/`: `composer.py` (assembles self + experience + the dialogue), `experience.py` (layered experience: nominations every N exchanges, a cache, pages, layers, and an archive of every nomination with its outcome), `pack.py`, and the dialogue (streaming; critic after sending, which must quote its evidence; stream filter and promise ledger; crisis backstop).
- `server/`: the enclave service (`enclave.py`): attestation, end-to-end encryption (`channel.py`), sealing users' experience with two keys (`vault.py`), the only network routes out (`netutil.py`: Anthropic and Deepgram), voice tokens (`voice.py`).
- `llm.py`: the Anthropic API, plain HTTPS. Each role names a Claude model id. A `.env` next to it is read if present.
- `enclave/`: the reproducible enclave image. `deploy/`: what it proves, how to build it reproducibly and how to verify it; the vsock proxy allowlist.
- `web/`: the chat page. It verifies the attestation in the browser, has no third-party scripts, and its files are hash-pinned (`tools/hash_web.py`).
- `tools/verify_attestation.py`: check a running server against a published PCR0.
