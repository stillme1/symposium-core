// Verifies a Nitro Enclave attestation document in the browser, with no third-party code.
// Checks: chain from the pinned AWS Nitro root, every signature, validity dates, CA flags,
// the COSE signature, our nonce, and that PCR0 is a published build.
"use strict";

const AWS_ROOT_SHA256 = "641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b";

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
async function sha256hex(b) { return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", b))); }

// ---------------------------------------------------------------- CBOR
function cborDecode(bytes) {
  let i = 0;
  const u = (n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + bytes[i++]; return v; };
  function item() {
    const ib = bytes[i++], major = ib >> 5, ai = ib & 31;
    if (ai === 31) {                 // indefinite length (the AWS Nitro document uses it): items until a 0xff break
      const brk = () => bytes[i] === 0xff ? (i++, true) : false;
      if (major === 4) { const a = []; while (!brk()) a.push(item()); return a; }
      if (major === 5) { const m = new Map(); while (!brk()) { const key = item(); m.set(key, item()); } return m; }
      if (major === 2 || major === 3) {
        const parts = []; while (!brk()) parts.push(item());
        if (major === 3) return parts.join("");
        const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0)); let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; } return out;
      }
      throw new Error("unsupported CBOR");
    }
    let n = ai < 24 ? ai : ai === 24 ? u(1) : ai === 25 ? u(2) : ai === 26 ? u(4) : ai === 27 ? u(8) : NaN;
    if (Number.isNaN(n)) throw new Error("unsupported CBOR");
    switch (major) {
      case 0: return n;
      case 1: return -1 - n;
      case 2: { const v = bytes.slice(i, i + n); i += n; return v; }
      case 3: { const v = new TextDecoder().decode(bytes.slice(i, i + n)); i += n; return v; }
      case 4: { const a = []; for (let k = 0; k < n; k++) a.push(item()); return a; }
      case 5: { const m = new Map(); for (let k = 0; k < n; k++) { const key = item(); m.set(key, item()); } return m; }
      case 6: return item();
      case 7: return ai === 20 ? false : ai === 21 ? true : null;
    }
  }
  const v = item();
  if (i !== bytes.length) throw new Error("trailing CBOR");
  return v;
}

function cborEncode(v) {
  const out = [];
  const head = (major, n) => {
    if (n < 24) out.push(major << 5 | n);
    else if (n < 256) out.push(major << 5 | 24, n);
    else if (n < 65536) out.push(major << 5 | 25, n >> 8, n & 255);
    else out.push(major << 5 | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255);
  };
  (function enc(x) {
    if (x instanceof Uint8Array) { head(2, x.length); for (const b of x) out.push(b); }
    else if (typeof x === "string") { const b = new TextEncoder().encode(x); head(3, b.length); for (const c of b) out.push(c); }
    else if (Array.isArray(x)) { head(4, x.length); x.forEach(enc); }
    else throw new Error("cborEncode: unsupported");
  })(v);
  return new Uint8Array(out);
}

// ---------------------------------------------------------------- DER / X.509
// start/end are absolute offsets into the outermost buffer, so slices of the whole certificate work.
function der(b, i = 0, base = 0) {
  const tag = b[i];
  let len = b[i + 1], hdr = 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let k = 0; k < n; k++) len = len * 256 + b[i + 2 + k]; hdr = 2 + n; }
  if (i + hdr + len > b.length) throw new Error("truncated DER");
  return { tag, start: base + i, end: base + i + hdr + len, cstart: base + i + hdr, content: b.subarray(i + hdr, i + hdr + len) };
}
function kids(node) {
  const out = []; let i = 0;
  while (i < node.content.length) { const k = der(node.content, i, node.cstart); out.push(k); i = k.end - node.cstart; }
  return out;
}
const OID = {
  ecdsaSha384: [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03],
  ecdsaSha256: [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02],
  p384: [0x2b, 0x81, 0x04, 0x00, 0x22],
  p256: [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07],
  basicConstraints: [0x55, 0x1d, 0x13],
};
function derTime(node) {
  const s = new TextDecoder().decode(node.content);
  const y = node.tag === 0x17 ? (+s.slice(0, 2) < 50 ? 2000 : 1900) + +s.slice(0, 2) : +s.slice(0, 4);
  const r = node.tag === 0x17 ? s.slice(2) : s.slice(4);
  return Date.UTC(y, +r.slice(0, 2) - 1, +r.slice(2, 4), +r.slice(4, 6), +r.slice(6, 8), +r.slice(8, 10));
}
function parseCert(bytes) {
  const [tbs, sigAlg, sigVal] = kids(der(bytes));
  const t = kids(tbs); const o = t[0].tag === 0xa0 ? 1 : 0;
  const [notBefore, notAfter] = kids(t[o + 3]);
  const spki = t[o + 5];
  const curveOid = Array.from(kids(kids(spki)[0])[1].content);
  let ca = false;
  const extWrap = t.find((k) => k.tag === 0xa3);
  if (extWrap) for (const ext of kids(kids(extWrap)[0])) {
    const e = kids(ext);
    if (eq(Array.from(e[0].content), OID.basicConstraints)) {
      const bc = kids(der(e[e.length - 1].content));
      ca = bc.length > 0 && bc[0].tag === 0x01 && bc[0].content[0] !== 0;
    }
  }
  return {
    tbs: bytes.slice(tbs.start, tbs.end), spki: bytes.slice(spki.start, spki.end),
    curve: eq(curveOid, OID.p384) ? "P-384" : eq(curveOid, OID.p256) ? "P-256" : null,
    sigHash: eq(Array.from(kids(sigAlg)[0].content), OID.ecdsaSha384) ? "SHA-384"
           : eq(Array.from(kids(sigAlg)[0].content), OID.ecdsaSha256) ? "SHA-256" : null,
    sig: sigVal.content.slice(1), notBefore: derTime(notBefore), notAfter: derTime(notAfter), ca,
  };
}
function derSigToRaw(sig, size) {
  const [r, s] = kids(der(sig));
  const fix = (x) => { let v = x.content; while (v.length > size && v[0] === 0) v = v.subarray(1);
    const o = new Uint8Array(size); o.set(v, size - v.length); return o; };
  const out = new Uint8Array(size * 2); out.set(fix(r)); out.set(fix(s), size); return out;
}
async function ecdsaVerify(spki, curve, hash, rawSig, data) {
  const key = await crypto.subtle.importKey("spki", spki, { name: "ECDSA", namedCurve: curve }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash }, key, rawSig, data);
}

// ---------------------------------------------------------------- the check
async function verifyAttestation(docBytes, { expectedPcr0, nonce, rootSha256 = AWS_ROOT_SHA256, now = Date.now() }) {
  const fail = (why) => { throw new Error(why); };
  const [protectedB, , payloadB, sig] = cborDecode(docBytes);
  if (cborDecode(protectedB).get(1) !== -35) fail("not signed with ES384");
  const p = cborDecode(payloadB);
  const bundle = p.get("cabundle");
  if ((await sha256hex(bundle[0])) !== rootSha256) fail("certificate chain doesn't start at the pinned root");
  const chain = [...bundle, p.get("certificate")].map(parseCert);
  for (let k = 0; k < chain.length; k++) {
    const c = chain[k];
    if (!(c.notBefore <= now && now <= c.notAfter)) fail(`certificate ${k} is not valid now`);
    if (k > 0) {
      const issuer = chain[k - 1];
      if (!issuer.ca) fail(`certificate ${k - 1} is not a CA`);
      const size = issuer.curve === "P-384" ? 48 : 32;
      if (!c.sigHash || !issuer.curve || !(await ecdsaVerify(issuer.spki, issuer.curve, c.sigHash, derSigToRaw(c.sig, size), c.tbs)))
        fail(`certificate ${k} is not signed by certificate ${k - 1}`);
    }
  }
  const leaf = chain[chain.length - 1];
  const sigStructure = cborEncode(["Signature1", protectedB, new Uint8Array(0), payloadB]);
  if (sig.length !== 96 || !(await ecdsaVerify(leaf.spki, "P-384", "SHA-384", sig, sigStructure))) fail("document signature is invalid");
  const pcr0 = hex(p.get("pcrs").get(0));
  if (!expectedPcr0.map((x) => x.toLowerCase()).includes(pcr0)) fail(`PCR0 ${pcr0.slice(0, 16)}… is not a published build`);
  if (!p.get("nonce") || !eq(Array.from(p.get("nonce")), Array.from(nonce))) fail("nonce mismatch (replayed?)");
  if (!p.get("public_key")) fail("no public key in the document");
  return { pcr0, moduleId: p.get("module_id"), publicKey: p.get("public_key"), timestamp: p.get("timestamp"),
           userData: p.get("user_data") || null };
}

window.Attest = { verifyAttestation, AWS_ROOT_SHA256, hex };
