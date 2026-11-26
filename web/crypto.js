// End-to-end channel to the enclave (mirrors server/channel.py) and the user's half of the sealing key.
"use strict";

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (b) => btoa(String.fromCharCode(...b));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));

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
    // Sends one message; calls onDelta(text) as the reply streams in; resolves with the final chunk.
    // Chunks are numbered inside the encryption, so the host can't reorder, drop or cut them.
    async send(obj, onDelta = () => {}, onStatus = null) {
      const m = n++, iv = rand(12);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${sid}|c2s|${m}|0`) },
        key, enc.encode(JSON.stringify(obj))));
      const body = { sid, n: m, iv: b64(iv), ct: b64(ct) };
      if (m === 0) body.pub = b64(pub);
      if (userId) body.user_id = userId;           // lets the host fetch the user's sealed experience
      const r = await fetch(apiBase + "/api/msg", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const reader = r.body.getReader();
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
        const { value, done } = await reader.read();
        if (value) buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const res = await handle(line);
          if (res.done) { if (res.error) throw new Error(res.error); return res; }
          if (res.delta) onDelta(res.delta);
          else if (res.status && onStatus) onStatus(res.status);
        }
        if (done) throw new Error("the reply was cut off");
      }
    },
  };
}

// The user's half of the sealing key: derived from their passphrase, here. The enclave combines it
// with its own master key, so neither the user nor the operator can open it alone.
const KDF_ITER = 600000;
async function userKey(pass, salt) {
  const base = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: KDF_ITER }, base, 256));
}
// A name the user picks -> a stable id the host stores their sealed experience under, and the salt
// for their passphrase. The same name + passphrase works on any device.
async function identity(name) {
  const h = async (t) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(t)));
  const userId = Attest.hex(await h("midwife-user|" + name.trim().toLowerCase()));
  return { userId, salt: (await h("midwife-salt|" + userId)).slice(0, 16) };
}

window.MCrypto = { openChannel, userKey, identity, b64, unb64, rand };
