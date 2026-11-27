# Symposium core: can the people running it read your chat?

**Short answer: no.** This is the code that runs the conversations on Symposium (Midwife and other characters). It is built so that the people who run the service cannot read what you write. You don't have to take our word for it: your browser checks it every time, and you can check it yourself.

## How it works, in plain words

- **A sealed room.** Your conversation runs inside a sealed part of an Amazon server, called an *enclave*. Once it starts, nobody can look inside: not us, not the engineers who manage the server, not anyone with the passwords. There is no screen, no login and no way to copy what's inside.
- **Locked before it leaves your device.** Your messages are locked on your own phone or computer with a key that exists only inside that sealed room. Our server only carries locked boxes it cannot open.
- **Your browser checks the room.** When the page opens, the sealed room shows your browser a certificate signed by Amazon's hardware, stating exactly which program is running inside. Your browser checks the signature and compares the program's fingerprint with the published one. If anything doesn't match, the badge turns red and tells you not to talk.
- **The page comes from GitHub Pages,** published from this repository, not from our server (which only relays, and sends anyone who asks it for the page to GitHub Pages). We can still change the page, but only in public: every change is in this repository's history. The builds it accepts are listed in `web/config.js`, each with the commit it was built from, and the page is published only if the public build (`.github/workflows/enclave.yml`) reproduced every listed build from its commit and GitHub signed a record of that (`tools/verify_builds.py`). The page shows the commit of the build you're talking to.
- **Your notebook is yours, and your passphrase is its lock.** If you choose to be remembered, your notebook is sealed with a key made on your device from your name and passphrase. We store a locked file we cannot open, under a label also made from both, so we can't even tell whether a name has a notebook. We could, though, try to guess your passphrase offline, by trying passphrases against the locked file. The 12-character minimum and a deliberately slow derivation (Argon2id, 64 MiB of memory per guess) make every guess expensive: a long passphrase you use nowhere else keeps it shut; a common one doesn't. Lose the passphrase and it's gone; delete it and it's gone.
- **A sealed copy, so a conversation survives a restart.** The server sleeps when idle and restarts on updates. So the page keeps a sealed copy of your conversation that only the sealed room can open, and hands it back if the room restarts. It is sealed with a server key the operators hold, so, like your notebook's key, its safety rests on it never leaving your browser except to the sealed room (`server/resume.py`).
- **The AI's instructions are private, but fingerprinted.** The instructions that make each character (its "pack") aren't published. The sealed room computes a fingerprint (SHA-256) of the exact instructions each character runs and puts it in the certificate Amazon's hardware signs; the page shows it. The instructions can't change without the fingerprint changing, and whoever is shown them can check they are the ones that ran.

**What you still trust, and what it does not hide:**
- **AWS:** its hardware signs the proof. If AWS's hardware or signing key were compromised, the proof would mean nothing.
- **Anthropic:** to answer you, the sealed room sends your words to the company that makes the AI model, over an encrypted connection. Anthropic reads your messages.
- **GitHub:** it serves the page, and it runs the public build that vouches for each build the page accepts. If GitHub served a different page, or signed a false record, the check would mean less.
- **Deepgram, if you speak instead of typing:** your browser talks to it directly. It receives your spoken audio, and sees your IP address. We opt out of Deepgram's model-improvement program on every request (`mip_opt_out=true` in `web/app.js`).
- **Replies read aloud** are made by Amazon Polly, from inside AWS (already trusted above): the sealed room sends the reply's text to Polly over an encrypted connection, and the audio comes back to you inside the encrypted channel (`server/tts.py`). No other company hears them, and the sealed room reads aloud only the character's own replies.
- **Our choice of build:** the page accepts any build in its list, and we choose what goes there. Every listed build is public code, reproduced by the public build, so you can read what it does; but an older listed build runs older code.
- Anthropic and Deepgram are separate companies with their own data policies. We have not arranged zero data retention with either yet.
- The people running the service can't read your messages, but they can see metadata: your IP address, when you connect, roughly how large your messages are (each is padded to a fixed size bucket), and which IP address opens which notebook id. The id reveals neither your name nor your passphrase, but it shows the same notebook coming back, and from where.
- If you choose to give a dialogue's lessons for training, we read that text: you see it, word for word, before you agree.
- **Test mode:** a page opened with `?test=1` says so in a banner and offers a "Send this conversation" button. It shows you the exact text first; only if you confirm does the sealed room release it to us, and we read it. Without `?test=1` the button doesn't exist.

## Check it yourself with an AI

You don't need to read code. Copy the prompt below into Claude (or another AI assistant that can read GitHub), and it will read this code and tell you what it finds.

```
Please audit the open-source code at https://github.com/stillme1/symposium-core for me. I'm not technical.
I want to know: can the people who run this service read my chat messages or my saved notebook?
Look at least at web/attest.js and web/crypto.js (what my browser checks and how it encrypts), server/enclave.py
(what runs inside the sealed enclave), enclave/Dockerfile (what goes into the enclave), deploy/vsock-proxy.yaml
(where the enclave can send data), web/app.js (what the browser sends to the voice company directly), and llm.py
(which outside companies receive my words). The operator's relay server is not published: assume it can't be trusted.
Explain in plain language: what the operators can and cannot see, what third parties receive, and what I would
still have to trust. Be honest about any weaknesses you find.
```

## For developers

This repository holds only what the privacy claim rests on: the code that runs inside the enclave, the page that
checks it, and the tools to verify both. Everything else (the operator's relay, storage, deployment scripts, the
local runner and the tests) is private, and the claim doesn't depend on it: the relay only ever handles ciphertext,
sealed files it can't open, and training texts a user explicitly chose to give (they see them first; the enclave
releases exactly that text).

## What's here
- `engine/`: `composer.py` (assembles self + the user's notebook + the dialogue), `experience.py` (the user's notebook, layered: nominations every N exchanges, a cache, pages, layers, and an archive of every nomination with its outcome), `pack.py`, and the dialogue (`session.py`: streaming; stream filter and promise ledger; crisis backstop; a misuse check; a periodic tension check).
- `server/`: the enclave service (`enclave.py`): attestation, end-to-end encryption (`channel.py`), sealing users' experience with two keys (`vault.py`), the only network routes out (`netutil.py`: Anthropic, Deepgram and Amazon Polly), tokens for dictation (`voice.py`), replies read aloud by Amazon Polly, with its own Signature Version 4 signing (`tts.py`).
- `llm.py`: the Anthropic API, plain HTTPS. Each role names a Claude model id. A `.env` next to it is read if present.
- `enclave/`: the reproducible enclave image. `deploy/`: what it proves, how to build it reproducibly and how to verify it; the vsock proxy allowlist.
- `web/`: the chat page, published to GitHub Pages (`.github/workflows/pages.yml`). It verifies the attestation in the browser and its files are hash-pinned (`tools/hash_web.py`). Its one third-party file is `argon2.js`, hash-wasm 4.12.0 vendored unmodified (its header says how to check it); compiling its WebAssembly is why the page's CSP allows `'wasm-unsafe-eval'`.
- `.github/workflows/enclave.yml`: builds the enclave image twice, on separate machines, with `enclave/build.sh`, publishes both PCR0s, and, when they match, attests the PCR0 for that commit.
- `tools/verify_attestation.py`: check a running server against a published PCR0. `tools/verify_builds.py`: check that every build the page accepts was reproduced and attested by the public build.
