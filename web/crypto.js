// End-to-end channel to the enclave (mirrors server/channel.py) and the user's half of the sealing key.
"use strict";

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (b) => btoa(String.fromCharCode(...b));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
// Every record is padded with spaces (JSON ignores them) to the next power of two, at least 512 bytes, so the host
// sees a message's size bucket, not its length (server/channel.py pads the replies the same way).
function pad(bytes) {
  let size = 512; while (size < bytes.length) size *= 2;
  const out = new Uint8Array(size).fill(32); out.set(bytes); return out;
}

// With accounts on (web/config.js), the signed-in session goes with every message; the host checks it.
const auth = () => (window.MCrypto.session ? { Authorization: "Bearer " + window.MCrypto.session } : {});

async function openChannel(enclaveSpki, apiBase, userId = null) {
  const enclaveKey = await crypto.subtle.importKey("spki", enclaveSpki, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const mine = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", mine.publicKey));
  const sid = Attest.hex(rand(16));
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: enclaveKey }, mine.privateKey, 256);
  const hk = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode(sid), info: enc.encode("midwife-e2e-v1") },
    hk, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  let n = 0;
  return {
    sid,
    // Sends one message; calls onDelta(text) as the reply streams in, and onRecord(record) for any other record before
    // the last (a spoken reply's audio); resolves with the final chunk.
    // Chunks are numbered inside the encryption, so the host can't reorder, drop or cut them.
    async send(obj, onDelta = () => {}, onRecord = null) {
      const m = n++, iv = rand(12);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${sid}|c2s|${m}|0`) },
        key, pad(enc.encode(JSON.stringify(obj)))));
      const body = { sid, n: m, iv: b64(iv), ct: b64(ct) };
      if (m === 0) body.pub = b64(pub);
      if (userId) body.user_id = userId;           // lets the host fetch the user's sealed experience
      // A network failure is named here, so the page never mistakes a bug (any other TypeError) for a restart.
      let r;
      try { r = await fetch(apiBase + "/api/msg", { method: "POST", headers: { "Content-Type": "application/json", ...auth() }, body: JSON.stringify(body) }); }
      catch (e) { if (e instanceof TypeError) throw new Error("no response from the server"); throw e; }
      if (!r.ok) {                                  // refused before the enclave (e.g. 429, too many requests): say why
        const t = await r.text().catch(() => "");
        let why; try { why = JSON.parse(t).error; } catch (e) { /* not JSON */ }
        throw Object.assign(new Error(why || `the server answered ${r.status}`), { code: `http_${r.status}` });
      }
      const reader = r.body.getReader();
      const read = () => reader.read().catch((e) => { if (e instanceof TypeError) throw new Error("the reply was cut off"); throw e; });
      let buf = "", expect = 0;
      const handle = async (line) => {
        const c = JSON.parse(line);
        if (c.error) throw new Error(c.error);
        if (c.k !== expect++) throw new Error("reply chunks out of order");
        const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(c.iv), additionalData: enc.encode(`${sid}|s2c|${m}|${c.k}`) },
          key, unb64(c.ct));
        return JSON.parse(dec.decode(pt));
      };
      for (;;) {
        const { value, done } = await read();
        if (value) buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const res = await handle(line);
          if (res.done) { if (res.error) throw Object.assign(new Error(res.error), { code: res.code }); return res; }
          if (res.delta) onDelta(res.delta);
          else if (onRecord) onRecord(res);
        }
        if (done) throw new Error("the reply was cut off");
      }
    },
  };
}

// A notebook's id and the user's half of its sealing key, both from the name AND the passphrase, here in the browser.
// The host stores the sealed notebook under the id, so without the passphrase nobody can tell whether a name has a
// notebook; the key goes to the enclave only inside the encrypted channel, where it is combined with the enclave's
// master key. Spec (tests/ in the private repo check it against an independent implementation):
//   n    = NFC(lowercase(trim(name)));  salt = SHA-256("symposium-notebook-salt-v1|" + n)[0:16]
//   root = Argon2id(NFC(passphrase), salt, t=3, m=64 MiB, p=1, 32 bytes)
//   id   = hex(HKDF-SHA256(root, salt="", info="symposium-notebook-id-v1", 32 bytes))
//   key  = HKDF-SHA256(root, salt="", info="symposium-notebook-key-v1", 32 bytes)
// Argon2id is slow and memory-hard on purpose: each guess at a passphrase costs an attacker the same.
const KDF = { iterations: 3, memorySize: 65536, parallelism: 1 };     // memorySize in KiB
async function identity(name, pass) {
  const n = name.trim().toLowerCase().normalize("NFC");
  const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("symposium-notebook-salt-v1|" + n))).slice(0, 16);
  const root = await hashwasm.argon2id({ password: pass.normalize("NFC"), salt, ...KDF, hashLength: 32, outputType: "binary" });
  const hk = await crypto.subtle.importKey("raw", root, "HKDF", false, ["deriveBits"]);
  const part = async (info) => new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) }, hk, 256));
  return { userId: Attest.hex(await part("symposium-notebook-id-v1")), key: await part("symposium-notebook-key-v1") };
}

// Each character keeps a separate notebook, stored under its own id (the enclave also checks that a notebook belongs
// to the character it is opened for):   id_c = hex(SHA-256("symposium-notebook-character-v1|" + c + "|" + id))
async function characterId(userId, character) {
  return Attest.hex(new Uint8Array(await crypto.subtle.digest("SHA-256",
    enc.encode(`symposium-notebook-character-v1|${character}|${userId}`))));
}

window.MCrypto = { openChannel, identity, characterId, b64, unb64, rand };
