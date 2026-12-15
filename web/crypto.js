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

// argon2 (13 KB) only opens a passphrase, so it loads when one is first used, pinned by the same integrity hash
// as the page's other scripts (index.html keeps the tag in a <template>, where tools/hash_web.py pins it).
let argonP = null;
function argonLoaded() {
  if (window.hashwasm) return Promise.resolve();
  return argonP || (argonP = new Promise((ok, no) => {
    const t = document.getElementById("lazy-argon2"), src = t && t.content.querySelector("script");
    if (!src) { no(new Error("the passphrase code isn't on this page")); return; }
    const s = document.createElement("script"); s.src = src.getAttribute("src"); s.integrity = src.getAttribute("integrity");
    s.onload = () => ok(); s.onerror = () => { argonP = null; no(new Error("the passphrase code couldn't load")); };
    document.head.append(s);
  }));
}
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
    // obj._host, if any, goes outside the encryption: what the host should attach (its sealed chat history: the index,
    // a chat to continue, chats to read); everything else is encrypted.
    async send(obj, onDelta = () => {}, onRecord = null) {
      const { _host, ...inner } = obj;
      const m = n++, iv = rand(12);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${sid}|c2s|${m}|0`) },
        key, pad(enc.encode(JSON.stringify(inner)))));
      const body = { sid, n: m, iv: b64(iv), ct: b64(ct) };
      if (m === 0) body.pub = b64(pub);
      if (!window.MCrypto.session && window.MCrypto.guest) body.guest = window.MCrypto.guest;   // before sign-in: a few exchanges per browser
      if (userId) Object.assign(body, _host, { user_id: userId });   // lets the host fetch the user's sealed notebook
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
  await argonLoaded();
  const root = await hashwasm.argon2id({ password: pass.normalize("NFC"), salt, ...KDF, hashLength: 32, outputType: "binary" });
  return fromRoot(root, "symposium-notebook-id-v1", "symposium-notebook-key-v1");
}

// Each character keeps a separate notebook, stored under its own id (the enclave also checks that a notebook belongs
// to the character it is opened for):   id_c = hex(SHA-256("symposium-notebook-character-v1|" + c + "|" + id))
async function characterId(userId, character) {
  return Attest.hex(new Uint8Array(await crypto.subtle.digest("SHA-256",
    enc.encode(`symposium-notebook-character-v1|${character}|${userId}`))));
}

// With accounts on, a notebook opens with a passkey instead (WebAuthn's PRF extension): the authenticator computes
// HMAC(a secret that never leaves it, a fixed public salt), after the person unlocks it. Nothing about it is sent to
// us, and nothing here is checked by a server: the passkey is used as a key, not to sign in (the email link does that).
// One notebook key, several passkeys (as password managers do): the notebook's key K (its id and its key, as
// identity() gives) is kept by us only WRAPPED, once under each passkey (or passphrase) that opens it, so any of them
// opens the same notebook and we can open none. A new notebook's K is random.
//   prf  = PRF(credential, "ayigora-notebook-v1")                                            (32 bytes)
//   cred = hex(SHA-256(credential id))   (a passphrase: hex(SHA-256("ayigora-passphrase-v1")))
//   wrap = iv || AES-GCM(HKDF-SHA256(prf, salt="", info="ayigora-wrap-v1"), id bytes || key, aad "ayigora-wrap-v1|" + cred)
//   tag  = hex(SHA-256("ayigora-notebook-tag-v1|" + hex(key)))[0:16]      groups the passkeys of one notebook
// A notebook made before wrapping (a passkey with no wrap yet) keeps the K its passkey derived, so nothing is
// re-encrypted:  id = hex(HKDF-SHA256(prf, info="ayigora-passkey-id-v1")), key = ...info "ayigora-passkey-key-v1"
const PRF_SALT = enc.encode("ayigora-notebook-v1");
const noPrf = () => Object.assign(new Error("this browser or passkey can't make a key"), { code: "no_prf" });
const sha = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
const unhex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
async function hkdf(root, info) {
  const hk = await crypto.subtle.importKey("raw", root, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) }, hk, 256));
}
async function fromRoot(root, idInfo, keyInfo) {
  return { userId: Attest.hex(await hkdf(root, idInfo)), key: await hkdf(root, keyInfo) };
}
// false only when the browser says it can't; unknown counts as maybe (the first use tells)
async function prfMaybe() {
  if (!window.PublicKeyCredential || !navigator.credentials) return false;
  try {
    if (PublicKeyCredential.getClientCapabilities) {
      const c = await PublicKeyCredential.getClientCapabilities();
      if (c["extension:prf"] === false) return false;
    }
  } catch (e) { /* unknown */ }
  return true;
}
// A passkey unlocked: { cred, root, other } (other: it came from another device, through the browser's own QR flow).
// other=true asks the browser to offer that flow first.
async function passkeyGet({ rawId = null, other = false } = {}) {
  const a = await navigator.credentials.get({ publicKey: { challenge: rand(32), rpId: location.hostname,
    userVerification: "required", allowCredentials: rawId ? [{ type: "public-key", id: rawId }] : [],
    ...(other ? { hints: ["hybrid"] } : {}), extensions: { prf: { eval: { first: PRF_SALT } } } } });
  const r = (a.getClientExtensionResults().prf || {}).results;
  if (!r || !r.first) throw noPrf();
  return { cred: Attest.hex(await sha(a.rawId)), root: new Uint8Array(r.first),
           other: a.authenticatorAttachment === "cross-platform" };
}
// A new passkey (a random user handle, so it never replaces another passkey on the same device). Creating one often
// returns no PRF result, so it is then asked for once more.
async function passkeyCreate(label) {
  const c = await navigator.credentials.create({ publicKey: {
    rp: { id: location.hostname, name: "Ayigora" }, challenge: rand(32),
    user: { id: rand(16), name: label, displayName: label },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    extensions: { prf: { eval: { first: PRF_SALT } } } } });
  const p = c.getClientExtensionResults().prf || {};
  if (p.results && p.results.first) return { cred: Attest.hex(await sha(c.rawId)), root: new Uint8Array(p.results.first), other: false };
  if (p.enabled === false) throw noPrf();
  return passkeyGet({ rawId: new Uint8Array(c.rawId) });
}
// Without PRF: a passphrase, salted with the account's id (not a name), through the same Argon2id as identity().
//   salt = SHA-256("ayigora-account-salt-v1|" + account id)[0:16]; before wrapping, K came from infos
//   "ayigora-account-id-v1", "ayigora-account-key-v1"
async function passphraseUnlock(accountId, pass) {
  const salt = (await sha(enc.encode("ayigora-account-salt-v1|" + accountId))).slice(0, 16);
  await argonLoaded();
  const root = await hashwasm.argon2id({ password: pass.normalize("NFC"), salt, ...KDF, hashLength: 32, outputType: "binary" });
  return { cred: Attest.hex(await sha(enc.encode("ayigora-passphrase-v1"))), root, passphrase: true };
}
// The K a notebook had before wrapping (from this unlock), and a new one.
const legacyK = (u) => u.passphrase ? fromRoot(u.root, "ayigora-account-id-v1", "ayigora-account-key-v1")
                                    : fromRoot(u.root, "ayigora-passkey-id-v1", "ayigora-passkey-key-v1");
const newK = () => ({ userId: Attest.hex(rand(32)), key: rand(32) });
async function wrapKey(u) {
  return crypto.subtle.importKey("raw", await hkdf(u.root, "ayigora-wrap-v1"), "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function wrapK(u, k) {
  const iv = rand(12), ad = enc.encode("ayigora-wrap-v1|" + u.cred);
  const pt = new Uint8Array(64); pt.set(unhex(k.userId)); pt.set(k.key, 32);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: ad }, await wrapKey(u), pt));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
async function unwrapK(u, wrap) {            // throws if this passkey (or passphrase) isn't the one it was wrapped under
  const w = unb64(wrap), ad = enc.encode("ayigora-wrap-v1|" + u.cred);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: w.slice(0, 12), additionalData: ad },
    await wrapKey(u), w.slice(12)));
  return { userId: Attest.hex(pt.slice(0, 32)), key: pt.slice(32) };
}
async function notebookTag(k) {
  return Attest.hex(await sha(enc.encode("ayigora-notebook-tag-v1|" + Attest.hex(k.key)))).slice(0, 16);
}

// A piece sealed in the browser (private share, inbox): b64(iv || AES-GCM(HKDF(raw, info), json, aad info)).
async function sealKey(raw, info) {
  return crypto.subtle.importKey("raw", await hkdf(raw, info), "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function sealObj(raw, info, obj) {
  const iv = rand(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(info) },
    await sealKey(raw, info), enc.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
async function unseal(raw, info, blob) {
  const w = unb64(blob);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: w.slice(0, 12), additionalData: enc.encode(info) },
    await sealKey(raw, info), w.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}
window.MCrypto = { openChannel, seal: sealObj, unseal, identity, characterId, prfMaybe, passkeyGet, passkeyCreate, passphraseUnlock, legacyK, newK,
  wrapK, unwrapK, notebookTag, b64, unb64, rand };
