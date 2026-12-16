// Ayigora web chat. Flow: verify the enclave -> open or create the user's notebook (name + passphrase)
// -> encrypted chat -> end: today's page; notebook saved sealed.
// Signed in (accounts), the page is an app instead: a chat straight away, past chats in a sidebar, settings.
"use strict";

const C = window.MIDWIFE_CONFIG;
const $ = (id) => document.getElementById(id);
const show = (id, on = true) => { $(id).hidden = !on; };
const status = (t) => { $("status").textContent = t || ""; };
// A short message that comes and goes, where the person is looking (not the page's bottom line).
let toastT = null;
function tell(t) {
  const el = $("toast"); el.textContent = t; el.hidden = false; clearTimeout(toastT);
  toastT = setTimeout(() => { el.hidden = true; }, Math.max(3500, t.length * 60));
}
// An in-page sheet instead of the browser's confirm/prompt: a title, a few lines, and the buttons. With `input`, a
// field ({label, value, match, type}); `match` must be typed exactly. With `run`, the work happens in the sheet: its
// error shows there, and what it returns ({title, body}) replaces the sheet's text, with Done. Resolves to the input's
// value (or true), or null on Cancel.
function ask({ title, body = "", ok = "OK", cancel = "Cancel", danger = false, input = null, run = null }) {
  const d = $("ask"), f = $("ask-form"), okB = $("ask-ok"), noB = $("ask-cancel"), inp = $("ask-input");
  $("ask-title").textContent = title; $("ask-error").textContent = "";
  const b = $("ask-body"); b.replaceChildren();
  for (const t of [].concat(body).filter(Boolean)) b.append(Object.assign(document.createElement("p"), { textContent: t }));
  show("ask-field", !!input);
  if (input) { $("ask-label").textContent = input.label; inp.type = input.type || "text"; inp.value = input.value || ""; inp.maxLength = input.max || 200; }
  okB.textContent = ok; okB.className = "big" + (danger ? " danger" : ""); okB.disabled = false; show("ask-cancel", cancel !== false);
  noB.textContent = cancel || "Cancel"; noB.disabled = false;
  return new Promise((done) => {
    let finished = false;
    const close = (v) => { finished = true; f.onsubmit = null; noB.onclick = null; d.onclose = null; if (d.open) d.close(); done(v); };
    noB.onclick = () => close(null);
    d.onclose = () => { if (!finished) close(null); };
    f.onsubmit = async (e) => {
      e.preventDefault();
      if (finished) return;
      const v = input ? inp.value.trim() : true;
      if (input && input.match && v !== input.match) { $("ask-error").textContent = `Type ${input.match} to confirm.`; inp.focus(); return; }
      if (input && !v) { inp.focus(); return; }
      if (!run) { close(v); return; }
      okB.disabled = true; noB.disabled = true; $("ask-error").textContent = ""; const was = okB.textContent; okB.textContent = "One moment…";
      try {
        const r = await run(v);
        if (!r) { close(v); return; }
        $("ask-title").textContent = r.title; b.replaceChildren();
        for (const t of [].concat(r.body).filter(Boolean)) b.append(Object.assign(document.createElement("p"), { textContent: t }));
        show("ask-field", false); show("ask-cancel", false); okB.className = "big"; okB.textContent = "Done"; okB.disabled = false;
        f.onsubmit = (e2) => { e2.preventDefault(); close(v); if (r.done) r.done(); };
        d.onclose = () => { if (!finished) { close(v); if (r.done) r.done(); } };
      } catch (err) {
        $("ask-error").textContent = plain(err); okB.textContent = was; okB.disabled = false; noB.disabled = false;
      }
    };
    d.showModal(); (input ? inp : okB).focus(); if (input && input.value) inp.select();
  });
}
// The characters on offer (web/config.js); the first is picked unless ?c=<id> picks another.
const QUERY = new URLSearchParams(location.search);
const CHARS = C.characters;
const SHOWN = CHARS.filter((c) => !c.hidden);   // a hidden one isn't offered; its past chats still open
let char = SHOWN.find((c) => c.id === QUERY.get("c")) || SHOWN[0];
let NAME = char.name;           // the character's display name
// Test mode (?test=1): a banner, and a button to send the conversation to the builder, with consent each time.
const TEST = QUERY.get("test") === "1";
const TOUCH = matchMedia("(pointer: coarse)").matches;   // a phone or tablet: Return makes a new line; the button sends
const mood = (m) => { document.body.classList.toggle("thinking", m === "thinking"); };

let enclaveKey = null, channel = null;
// The user's notebook (diary + relationship) is sealed: only the enclave can open it, with a key derived here from
// their name and passphrase. The host stores it under an id derived, separately, from the same two.
let me = null;            // { userId, key, create }: userId is this character's notebook id (crypto.js)
let idCache = null;       // { kind, name?, pass?, base, key }: kept in memory only, so switching character is quick
let unfound = null;       // the same, for a name + passphrase with no notebook, until the user chooses to create it
let nbMode = "open";      // a new name and passphrase are offered a fresh start
let pageText = null;
let explainOn = false;    // whether this character offers "Explain"
let moveOnOn = false;     // whether this character offers "Step back" (the move_on request)
let insightOn = false;    // whether this character offers "Insight" (an outside reader)
let explainMore = true;
let proofDone = null;
const proofReady = new Promise((ok) => { proofDone = ok; });   // true once verified and the landing (or app) is set; false if not

// ---------------------------------------------------------------- 1. verify the server
// Checks the server's signed document, fresh each time (also after a restart: a new enclave has a new key).
// A failed proof (e.proof) is told apart from an outage: a server that is asleep, down or unreachable proves nothing
// either way, so it is shown as an outage and retried, never as "not sealed".
async function attest() {
  const nonce = MCrypto.rand(32);
  const res = await hello(nonce);
  if (res.error) throw Object.assign(new Error(res.error), { outage: true });
  const dev = res.dev === true;
  const proofFailed = (e) => Object.assign(e, { proof: true });
  if (dev && !C.allowDev) throw proofFailed(new Error("the server is in dev mode (not an enclave)"));
  const rootSha256 = dev ? res.dev_root_sha256 : Attest.AWS_ROOT_SHA256;
  // Only the builds listed in config.js, which the public CI reproduced from the commit named beside each.
  const expected = dev ? [res.dev_pcr0] : C.builds.map((b) => b.pcr0);
  let out;
  try { out = await Attest.verifyAttestation(MCrypto.unb64(res.attestation), { expectedPcr0: expected, nonce, rootSha256 }); }
  catch (e) { throw proofFailed(e); }
  enclaveKey = out.publicKey;
  return { out, dev };
}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
// What an outage looks like: one quiet line under the header, retried until the server answers.
function outage(e) {
  if (!e) { show("outage", false); return; }
  $("outage").textContent = e.waking ? e.waking : e.asleep ? "Ayigora is waking up. One moment…"
    : navigator.onLine === false ? "You're offline. Retrying when you're back…" : "Can't reach Ayigora right now. Retrying…";
  show("outage");
}
// Plain words for a failed request: an outage is said as one, never as raw error text.
function plain(e) {
  const m = (e && e.message) || "";
  if (!e || e.code === "http_502" || e.code === "http_503" || e.code === "http_504" || /no response|cut off|unreachable|answered 5\d\d|Failed to fetch|NetworkError|Load failed|JSON/.test(m))
    return "Ayigora can't be reached right now. Try again in a moment.";
  if (e instanceof TypeError || e instanceof ReferenceError || /Cannot read|is not a function|undefined|null\b/.test(m))
    return "Something went wrong on this page. Try again.";
  return m.replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, ".");
}

let earlyAccount = null;                   // the session check, run alongside the proof (owner decision 7, 2026-12-15)
async function verify() {
  const badge = $("badge");
  let proved = null;
  // Only the host sees this request (the token goes to it either way), and nothing of a chat is sent before the
  // proof is checked; so it needn't wait for the proof. About 0.8 s less on the loading screen.
  if (ACC && !/^#signin=/.test(location.hash) && local(SESSION)) {
    MCrypto.session = local(SESSION);
    earlyAccount = accountCall("/api/session").then((r) => r.account, (e) => { throw e; }); earlyAccount.catch(() => {});
  }
  for (let tries = 0; !proved; tries++) {
    try { proved = await attest(); }
    catch (e) {
      if (e.proof) { failedProof(e); return; }
      outage(e); verdict("warn", "Can't check right now", "The server didn't answer, so its proof couldn't be checked yet. Nothing is sent until it is.");
      await sleep(Math.min(15000, 3000 + tries * 2000));
    }
  }
  outage(null);
  try {
    const { out, dev } = proved;
    badge.className = "badge " + (dev ? "warn" : "ok");
    $("badge-text").textContent = dev ? "Dev mode: not sealed" : "Sealed"; $("badge-text").dataset.short = dev ? "Dev mode" : "Sealed";
    verdict(dev ? "warn" : "ok", dev ? "Not sealed" : "Sealed", dev
      ? "This server isn't running in an enclave yet. Its proof is signed by a test key, so it proves nothing: the people running it could read what you write. Don't share anything private here."
      : "The server proved, with a document signed by AWS's hardware, that it runs the published code inside sealed hardware we can't open.");
    $("proof-details").innerHTML = "";
    const packs = packFingerprints(out.userData);
    const build = dev ? null : C.builds.find((b) => b.pcr0.toLowerCase() === out.pcr0.toLowerCase());
    for (const [k, v] of [["Build fingerprint (PCR0)", out.pcr0],
                          ...(build ? [["Built from commit", build.commit]] : []),
                          ...packs.map(([id, sha]) => [`Instructions fingerprint: ${(CHARS.find((c) => c.id === id) || { name: id }).name}`, sha]),
                          ["Module", out.moduleId], ["Signed at", new Date(out.timestamp).toISOString()]]) {
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd");
      if (build && v === build.commit && /^[0-9a-f]{40}$/.test(v)) {      // a link to the code that was built
        const a = document.createElement("a"); a.href = `https://github.com/stillme1/symposium-core/tree/${v}`;
        a.target = "_blank"; a.rel = "noopener"; a.textContent = v; dd.append(a);
      } else dd.textContent = v;
      $("proof-details").append(dt, dd);
    }
  } catch (e) { /* the details are a courtesy; the proof itself passed */ }
  if (ACC) await signIn();                  // before resuming: messages need the session
  if (!(await resumeSaved())) await landing();
  proofDone(true);
}
// Only a proof that fails shows the lock in the header: then the person shouldn't talk to this server.
function failedProof(e) {
  proofDone(false); outage(null); document.documentElement.classList.remove("returning");
  const badge = $("badge");
  badge.className = "badge bad";
  $("badge-text").textContent = "Not sealed: don't use"; $("badge-text").dataset.short = "Not sealed";
  verdict("bad", "Not sealed", `This server could NOT prove it runs the published code in an enclave (${e.name}: ${e.message}). Don't talk to it.`);
  show("proof");
}

// The proof's verdict: ok, warn or bad; a word; and why.
function verdict(cls, word, why) {
  $("verdict").className = "group " + cls; $("proof-big").textContent = word; $("proof-text").textContent = why;
  $("proof-when").textContent = cls === "ok" ? `Checked on this device at ${new Date().toLocaleTimeString()}` : "";
}

// Where a visitor came from (a link with ?ref=ig): the server keeps one count per day per tag, "open", "chat", and
// how far the chat went ("x3", "x5", "x10", "x20" messages sent), with no id and nothing about the person or what
// they wrote. Each step is counted once per tab; the tag leaves the address bar.
const REF = (() => {
  try {
    const u = new URL(location.href), r = (u.searchParams.get("ref") || "").toLowerCase();
    if (r) { u.searchParams.delete("ref"); history.replaceState(history.state, "", u); }
    if (/^[a-z0-9_-]{1,20}$/.test(r)) sessionStorage.setItem("ref", r);
    return sessionStorage.getItem("ref") || "";
  } catch (_) { return ""; }
})();
function visit(step) {
  try {
    if (!REF || sessionStorage.getItem("ref-" + step)) return;
    sessionStorage.setItem("ref-" + step, "1");
    fetch(C.apiBase + "/api/visit", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: REF, step }) }).catch(() => {});
  } catch (_) { /* storage blocked: not counted */ }
}

// Counts this tab's sent messages, to report how far a tagged visitor's chat went (only at 3, 5, 10 and 20).
function sent() {
  try {
    if (!REF) return;
    const n = +(sessionStorage.getItem("ref-sent") || 0) + 1;
    sessionStorage.setItem("ref-sent", String(n));
    if ([3, 5, 10, 20].includes(n)) visit("x" + n);
  } catch (_) { /* storage blocked: not counted */ }
}

const helloOnce = (nonce) => fetch(C.apiBase + "/api/hello", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ nonce: MCrypto.b64(nonce) }), signal: AbortSignal.timeout(10000) })
  .then((r) => { if (!r.ok) throw Object.assign(new Error(`the server answered ${r.status}`), { outage: true }); return r.json(); })
  .catch((e) => { throw Object.assign(e, { outage: true }); })
  .then((res) => { visit("open"); return res; });      // counted once the server is awake to hear it

// The server stops itself when nobody has talked for a while. If it can't be reached at all, wake it and wait.
async function hello(nonce) {
  try { return await helloOnce(nonce); }
  catch (e) { if (!C.wakeUrl || !e.outage) throw e; }
  const start = Date.now(), EXPECT = 60;                    // waking usually takes 20 to 60 seconds
  // A countdown, updated every second: in the status line, and on the landing (under its button) and in the chat
  // (over the text box), where a first-time visitor is waiting.
  const tick = () => {
    const left = EXPECT - Math.round((Date.now() - start) / 1000);
    const t = left > 0 ? `Ayigora is waking up… about ${left} s` : left > -60 ? "Ayigora is waking up… almost there"
                       : "Ayigora is waking up… taking longer than usual";
    outage({ waking: t }); wake(`${t}. It sleeps when nobody is talking.`);
  };
  tick(); const timer = setInterval(tick, 1000);
  try {
    while (Date.now() - start < 300000) {
      fetch(C.wakeUrl, { method: "POST" }).catch(() => {});   // again each time: a server still stopping can't start yet
      await new Promise((ok) => setTimeout(ok, 5000));
      try { const res = await helloOnce(nonce); outage(null); return res; } catch (e) { /* not up yet */ }
    }
  } finally { clearInterval(timer); wake(""); }
  throw Object.assign(new Error("the server didn't wake up"), { asleep: true, outage: true });
}

function wake(t) { document.querySelectorAll(".wake").forEach((e) => { e.textContent = t; e.hidden = !t; }); }

// The enclave puts the SHA-256 of each character's private instructions (its pack) into the signed document.
function packFingerprints(userData) {
  try {
    const list = Object.entries(JSON.parse(new TextDecoder().decode(userData)).packs || {});
    return list.length ? list : [["instructions", "none loaded"]];
  } catch (e) { return [["instructions", "not reported"]]; }
}

// ---------------------------------------------------------------- accounts (config.js accounts: true)
// Sign-in is by an emailed one-time link (signin.html asks for it); the link opens this page at #signin=<token>,
// traded here for a session the page keeps and sends with every message. Signed in, the notebook (and its chat
// history) opens with a passkey (crypto.js: its PRF makes the key in the browser), or a passphrase where the browser
// can't; the account never sees the key. The older name + passphrase form stays, for notebooks made before.
const ACC = C.accounts === true;
let GUEST = false;                        // not signed in: a few exchanges, then "sign in to keep going"
if (!ACC) { $("choose").textContent = "Choose who questions you"; show("have-acct", false); }   // the page's own text is for accounts (no flicker)
const SESSION = "ayigora-session", UNSAVED = "ayigora-unsaved";
let account = null, unsaved = false;          // unsaved: a notebook dialogue has turns its notebook doesn't have yet
const local = (k, v) => {                     // localStorage, quietly absent when storage is off
  try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); }
  catch (e) { /* storage off */ }
  return null;
};
function device() {                           // a random id for this browser (a guest's few exchanges; sign-in)
  let d = local("ayigora-device");
  if (!d) { d = Attest.hex(MCrypto.rand(16)); local("ayigora-device", d); }
  return d;
}
async function accountCall(path, body = {}) {
  const r = await fetch(C.apiBase + path, { method: "POST", headers: { "Content-Type": "application/json",
    ...(MCrypto.session ? { Authorization: "Bearer " + MCrypto.session } : {}) }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(out.error || `the server answered ${r.status}`), { code: `http_${r.status}` });
  return out;
}
async function signIn() {                     // true if signed in (a link just used, or a session kept from before)
  const m = location.hash.match(/^#signin=([\w-]+)$/);
  if (m) {
    history.replaceState(null, "", location.pathname + location.search);
    try { const r = await accountCall("/api/session", { signin: m[1], device: device() }); local(SESSION, r.session); account = r.account; }
    catch (e) { status(`Couldn't sign you in. ${plain(e)}`); }
  }
  MCrypto.session = local(SESSION);
  if (!MCrypto.session) return false;
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) { /* not offered */ }   // ask the browser not to evict the sign-in
  if (!account) {
    try { account = earlyAccount ? await earlyAccount : (await accountCall("/api/session")).account; earlyAccount = null; }
    catch (e) { earlyAccount = null; if (e.code === "http_401") { signedOut(); return false; } }
  }
  return true;
}
function signedOut() { devKey.drop(); local(SESSION, null); MCrypto.session = null; account = null; document.body.classList.remove("signed", "app"); document.documentElement.classList.remove("returning"); }
// The plans, described as how people use them (owner: fair use is never a meter); reflections are counted.
const PLAN_NAME = { free: "Free", pro: "Pro", max: "Max", unlimited: "Unlimited" };
const PLAN_USE = { free: "a few conversations a week", pro: "most days", max: "every day, with room for reflections" };
function accountLine() {
  if (!account) return;
  const a = account;
  const left = a.plan !== "unlimited" ? `${a.pieces_left} reflection${a.pieces_left === 1 ? "" : "s"} left this month` : "";
  show("acct-line", false);
  $("set-acct").textContent = a.email;
  $("set-plan").textContent = [`${PLAN_NAME[a.plan] || a.plan} plan`, PLAN_USE[a.plan], left].filter(Boolean).join(" · ");
  show("portal", !!(a.subscribed && a.plan !== "unlimited" && C.portal)); if (C.portal) $("portal").href = C.portal;   // Dodo's portal: only for payers
  show("up-plans", a.plan === "free");    // upgrade any time, not only at the month's fair use
  show("up-max", a.plan === "pro");       // one step: Dodo moves the same subscription (never a second one)
  pricingButtons();
}
// Pricing's buy buttons: signed out, they sign in first (then go on to pay); Free goes to checkout; Pro moves to Max.
const PLAN_NEXT = "ayigora-plan-next";
function pricingButtons() {
  document.querySelectorAll("a.plan-go").forEach((a) => {
    const plan = a.dataset.plan, url = plan === "max" ? C.checkoutMax : C.checkout, mine = account && account.plan;
    a.classList.remove("off"); a.removeAttribute("aria-disabled"); a.onclick = null;
    if (!account) { a.href = "signin"; a.textContent = `Choose ${PLAN_NAME[plan]}`; a.onclick = () => local(PLAN_NEXT, JSON.stringify({ plan, at: Date.now() })); return; }
    if (mine === plan || mine === "unlimited" || (mine === "max" && plan === "pro")) {
      a.textContent = mine === plan ? "Your plan" : "Included"; a.href = "#"; a.classList.add("off"); a.setAttribute("aria-disabled", "true");
      a.onclick = (e) => e.preventDefault(); return;
    }
    if (mine === "pro" && plan === "max") { a.textContent = "Move to Max"; a.href = "#"; a.onclick = (e) => { e.preventDefault(); moveToMax(); }; return; }
    a.textContent = `Choose ${PLAN_NAME[plan]}`; a.href = url ? payLink(url) : "mailto:support@ayigora.com";
  });
}
function planNext() {                       // chose a plan on Pricing before signing in: on to its checkout now
  let n = null; try { n = JSON.parse(local(PLAN_NEXT) || "null"); } catch (e) { /* not ours */ }
  local(PLAN_NEXT, null);
  if (!n || Date.now() - n.at > 30 * 60 * 1000 || !account || account.plan !== "free") return false;
  const url = n.plan === "max" ? C.checkoutMax : C.checkout;
  if (!url) return false;
  location.href = payLink(url); return true;
}
// Pro to Max in one step (the relay asks Dodo to move the same subscription), or through support where it can't.
async function moveToMax() {
  if (!account.plan_change) {
    await ask({ title: "Move to Max", body: "Write to support@ayigora.com and we'll move your Pro subscription to Max ($15.99 a month), so you're never billed twice.", ok: "OK", cancel: false });
    return;
  }
  await ask({ title: "Move to Max?", ok: "Move to Max",
    body: "Max is $15.99 a month: every day, with room for reflections (30 a month). Dodo Payments charges the difference for the rest of this month now, on the card you pay Pro with.",
    run: async () => {
      await accountCall("/api/plan-change", { plan: "max" });
      for (let i = 0; i < 10; i++) {
        await sleep(2000);
        try { account = (await accountCall("/api/session")).account; } catch (e) { break; }
        if (account.plan === "max") break;
      }
      accountLine();
      if (account.plan === "max") { lapsed = false; show("paywall", false); return { title: "You're on Max", body: "Thank you." }; }
      return { title: "Almost there", body: "Dodo Payments is confirming the change. Your plan shows Max here as soon as it's through." };
    } });
}
// After the proof: without accounts, straight to choosing; with them, the landing until signed in, then the app.
async function landing() {
  if (!ACC) { show("setup"); return; }
  if (!(await signIn())) {                // a guest: a few exchanges before signing in (relay/accounts.py GUEST)
    GUEST = true; MCrypto.guest = device(); document.body.classList.add("guest");
    $("choose").textContent = "Start talking"; document.documentElement.classList.remove("returning");
    // From a piece's "Argue with this" (?from) or a "start one" link on Discover (?talk): straight into the chat.
    if (QUERY.has("talk") || QUERY.has("from")) { if (QUERY.has("talk")) { QUERY.delete("talk"); history.replaceState(null, "", location.pathname + (QUERY.size ? `?${QUERY}` : "") + location.hash); } toSetup(); }
    return;
  }
  document.body.classList.add("signed"); accountLine();
  if (planNext()) return;
  await enterApp();
  if (account && (account.state === "paywall" || account.capped)) paywalled();
  afterCheckout();
}
// At the month's fair use, chats and notebooks stay readable, downloadable and deletable; new exchanges wait for
// the 1st, or a bigger plan.
let lapsed = false;
// The plans card sits at the end of the chat, where the person is looking; one card, moved there again, never stacked.
function paywalled() {
  lapsed = true; payBox(); show("paywall");
  requestAnimationFrame(() => $("paywall").scrollIntoView({ block: "end", behavior: "smooth" }));
}
function payLink(url) { return `${url}${url.includes("?") ? "&" : "?"}email=${encodeURIComponent(account.email)}&disableEmail=true&metadata_aid=${account.id}&redirect_url=${encodeURIComponent(location.origin + location.pathname + "?paid=1")}`; }
async function afterCheckout() {          // back from Dodo: the plan arrives by webhook, usually within seconds
  if (!/[?&]paid=1/.test(location.search)) return;
  history.replaceState(null, "", location.pathname + location.hash);
  for (let i = 0; i < 20; i++) {
    try { account = (await accountCall("/api/session")).account; } catch (e) { return; }
    if (account.plan !== "free") { lapsed = false; show("paywall", false); accountLine(); notice(`You're on ${account.plan === "max" ? "Max" : "Pro"}. Thank you.`); return; }
    await new Promise((r) => setTimeout(r, 3000));
  }
  notice("Your payment hasn't reached us yet. If it doesn't show within a few minutes, write to support@ayigora.com.");
  show("pay-check");
}
function payBox() {                       // the checkout carries the account id back to us in its webhook
  const plan = account ? account.plan : "free";
  const pro = plan === "free" && C.checkout, max = plan === "free" && C.checkoutMax;
  show("pay", !!pro); show("pay-max", !!max); show("pay-max-move", plan === "pro");   // Pro to Max: the same subscription, moved
  show("pay-box", !!(pro || max) || plan === "pro");
  if (pro) $("pay").href = payLink(C.checkout);
  if (max) $("pay-max").href = payLink(C.checkoutMax);
  const soon = plan === "free" && !pro && !max ? "Pro is $7.99 a month and Max $15.99: write to support@ayigora.com and we'll set you up."
    : plan === "max" || plan === "unlimited" ? "You're on our biggest plan. If you need more, write to support@ayigora.com." : "";
  $("pay-soon").textContent = soon; show("pay-soon", !!soon);
}
const INAPP = /Instagram|FBAN|FBAV/.test(navigator.userAgent);   // Instagram's or Facebook's browser: forgets sign-ins
const PHONE = matchMedia("(pointer: coarse)").matches && !matchMedia("(display-mode: standalone)").matches && !navigator.standalone;
let walled = false;                       // past a guest's free conversation: Send shows the card again, without asking
function guestDone() {                    // the way on is in the notice itself, where the person is looking
  walled = true; document.body.classList.add("walled");
  document.querySelectorAll("#log .acts").forEach((a) => a.remove());   // nothing more to ask of this chat
  const old = $("log").querySelector("li.guest-wall");
  if (old) { $("log").append(old); toBottom(true); return; }   // one wall, moved to the end: never stacked
  notice("That's the free conversation. Sign in (it's free) to keep this chat and keep talking." +
    (INAPP ? " You're in Instagram's browser, which forgets you: open Ayigora in your own browser (⋯ menu, Open in browser), then sign in there." : ""));
  $("log").lastElementChild.classList.add("guest-wall");
  // "End and sum up" still works at the wall: the enclave doesn't count or refuse "end" (server/enclave.py COUNTED)
  const e = Object.assign(document.createElement("button"), { className: "link strong end-now", type: "button", textContent: "End and sum up" });
  e.title = "End the chat and see where it got to"; e.onclick = end;
  const a = Object.assign(document.createElement("a"), { className: "btn", href: "signin", textContent: "Sign in, free" });
  const c = Object.assign(document.createElement("button"), { className: "link save-copy", type: "button", textContent: "Save a copy" });
  c.title = "Save this conversation on your device (the print dialog: Save as PDF)"; c.onclick = printChat;
  $("log").lastElementChild.append(e, a, c); toBottom(true);
}
$("pay-check").onclick = async () => {
  try { account = (await accountCall("/api/session")).account; } catch (e) { return; }
  if (account.plan !== "free" && !account.capped) { lapsed = false; show("paywall", false); accountLine(); } else $("pay-check").textContent = "Not yet: give it a minute";
};
$("pay-max-move").onclick = () => moveToMax();
// A notebook dialogue's sealed copy is also kept in this browser while it has unsaved turns, so a closed tab can be
// saved on the next visit (it opens only with the notebook's key, from the name and passphrase).
let keptHere = false;                     // this dialogue wrote the copy (another's waits to be offered)
function keepUnsaved() {
  if (!ACC || !memoryChat || !me) return;
  if (unsaved && saved) { local(UNSAVED, JSON.stringify({ blob: saved, userId: me.userId, character: char.id })); keptHere = true; }
  else if (keptHere) { local(UNSAVED, null); keptHere = false; }
}
async function saveChat() {
  $("save-chat").disabled = true;
  try {
    const r = await talk({ type: "save" }); keep(r);
    if (r.retry) notice(`Not saved (${r.experience_error}). Nothing is lost: try again in a moment.`);
    else { unsaved = false; if (r.saved) me.create = false; keepUnsaved(); notice("Kept. Only you can open it."); }
  } catch (e) { if (e.code === "cap" || e.code === "paywall") paywalled(); else notice(`Not saved: ${plain(e)}`); }
  $("save-chat").disabled = false;
}
const CAP_NOTE = "You've used this month's conversations. They come back on the 1st.";
function saveLeftover() {                  // a chat that closed before its notebook had it: saved now, without asking
  let u = null; try { u = JSON.parse(local(UNSAVED) || "null"); } catch (e) { /* not ours */ }
  if (ACC && u && me && !me.create && u.userId === me.userId && u.character === char.id) saveUnsaved();
}
async function saveUnsaved() {
  const u = JSON.parse(local(UNSAVED));
  try {
    const ch = await MCrypto.openChannel(enclaveKey, C.apiBase, me.userId);
    await ch.send({ type: "resume", blob: u.blob, user_key: MCrypto.b64(me.key) });
    const r = await ch.send({ type: "save" });
    if (!r.retry) local(UNSAVED, null);     // else kept, and tried again next time
  } catch (e) { /* kept, and tried again next time */ }
}

// ---------------------------------------------------------------- the character
function pickChar(id) {
  char = CHARS.find((c) => c.id === id) || CHARS[0]; NAME = char.name;
  document.body.dataset.char = char.id;         // the character's colour and mark (style.css)
  document.querySelectorAll(".cname").forEach((e) => { e.textContent = NAME; });
  const r = document.querySelector(`#who input[value="${char.id}"]`); if (r) r.checked = true;
  $("pick").value = char.id;
}
function buildChooser() {
  if (SHOWN.length < 2) return;
  for (const c of SHOWN) {
    const l = document.createElement("label"), r = document.createElement("input");
    l.dataset.id = c.id;
    r.type = "radio"; r.name = "who"; r.value = c.id; r.checked = c.id === char.id;
    r.onchange = () => {                     // another character keeps another notebook: open it again
      pickChar(c.id);
      if (me) { me = null; unfound = null; show("exp-ready", false); show("exp-form"); show("no-memory-box"); $("exp-error").textContent = ""; }
    };
    const part = (cls, text) => { const e = document.createElement("span"); e.className = cls; e.textContent = text; return e; };
    l.append(r, part("nm", c.name));
    if (c.quote) l.append(part("q", `\u201c${c.quote}\u201d`));
    if (c.about) l.append(part("ab", c.about));
    if (c.after) l.append(part("af", c.after));
    $("who").append(l);
  }
}

// ---------------------------------------------------------------- 2. the notebook
async function oneOff(userId, msg) {      // a one-off request on its own channel, closed after it
  const ch = await MCrypto.openChannel(enclaveKey, C.apiBase, userId);
  return ch.send({ ...msg, close: true });
}
const expCall = (msg) => oneOff(me.userId, { ...msg, character: char.id, user_key: MCrypto.b64(me.key) });   // their notebook

// The id comes from the name AND the passphrase, so a wrong passphrase finds nothing, exactly like a new name.
async function expGo() {
  const name = $("exp-name").value.trim(), pass = $("exp-pass").value;
  $("exp-error").textContent = ""; show("exp-create-instead", false);
  if (!name) { $("exp-error").textContent = "Pick a name you'll remember."; return; }
  if (pass.length < 12) { $("exp-error").textContent = "Use at least 12 characters. There's no way to recover it."; return; }
  try {
    status("Preparing… this takes a few seconds, on purpose: it makes guessing your passphrase slow.");
    if (!idCache || idCache.name !== name || idCache.pass !== pass) {
      const id = await MCrypto.identity(name, pass);
      idCache = { name, pass, base: id.userId, key: id.key };
    }
    me = { userId: await MCrypto.characterId(idCache.base, char.id), key: idCache.key, create: false };
    try {                                  // opening it checks the name, the passphrase, and that nothing was altered
      const v = await expCall({ type: "experience_view" });
      applySettings(v.settings);
      status(nbMode === "new" ? "You already have chats under that name and passphrase, so they're open." : "");
    } catch (e) {
      if (e.code !== "no_notebook") throw e;
      status("");
      if (nbMode === "open") {
        $("exp-error").textContent = "Nothing saved under that name and passphrase yet. New here? Start fresh. (If you've been here before, check for a typo first.)";
        unfound = { ...me, create: true }; me = null; show("exp-create-instead"); return;
      }
      me.create = true;
    }
    notebookReady();
  } catch (e) { $("exp-error").textContent = plain(e); me = null; status(""); }
}

function applySettings(st) {
  $("exp-share").checked = st.share_diary !== false;
  histMode = st.history === "device" ? "device" : "host"; if (APP) local(HIST_MODE, histMode);
  document.querySelector(`input[name="hist-mode"][value="${histMode}"]`).checked = true;
}

function notebookReady() {
  if (APP) { idCache.kind = "name"; show("settings", false); unlocked(); newChat(); return; }   // an older notebook
  show("exp-form", false); show("exp-create-instead", false); show("exp-ready"); show("exp-entries", false); show("no-memory-box", false);
  show("exp-view", !me.create); show("exp-delete-all", !me.create);
}

async function viewExperience() {
  const box = $("exp-entries");
  if (!box.hidden) { show("exp-entries", false); return; }
  box.textContent = "Opening…"; show("exp-entries");
  try {
    const v = await expCall({ type: "experience_view" });
    box.innerHTML = "";
    for (const [kind, label] of [["diary", "Who you are"], ["relationship", "What you've examined together"]]) {
      const h = document.createElement("h3"); h.textContent = label; box.append(h);
      const nb = v.experience[kind];
      if (!nb || !nb.entries.length) { const p = document.createElement("p"); p.className = "small"; p.textContent = "Nothing yet."; box.append(p); continue; }
      for (const e of nb.entries) {
        const row = document.createElement("div"); row.className = "entry";
        const t = document.createElement("span"); t.textContent = e.text;
        const m = document.createElement("small"); m.textContent = e.count > 1 ? `came up ${e.count} times` : "";
        const b = document.createElement("button"); b.className = "link danger"; b.textContent = "Delete";
        b.onclick = () => ask({ title: "Forget this?", body: `${NAME} won't remember it. This can't be undone.`, ok: "Forget it", danger: true,
          run: async () => { await expCall({ type: "experience_delete", kind, entry: e.id }); row.remove(); } });
        row.append(t, m, b); box.append(row);
      }
      if (nb.archived) { const p = document.createElement("p"); p.className = "small"; p.textContent = `${nb.archived} older ${nb.archived === 1 ? "entry is" : "entries are"} kept but not shown.`; box.append(p); }
    }
  } catch (e) { box.textContent = `Couldn't open. ${plain(e)}`; }
}

async function setShare() {
  if (!me || me.create) return;          // new experience takes the setting when first saved
  try { await expCall({ type: "experience_settings", share_diary: $("exp-share").checked }); status("Saved."); }
  catch (e) { status(`Not saved. ${plain(e)}`); }
}

async function deleteAll() {
  if (APP) return deleteNotebook(char.id);
  await ask({ title: "Delete everything?", danger: true, ok: "Delete",
    body: `Everything ${NAME} remembers, with every backup. Nothing of you will be remembered. This can't be undone.`,
    run: async () => {
      await expCall({ type: "experience_delete_all" });
      me = null; idCache = null; show("exp-ready", false); show("exp-form"); show("no-memory-box"); tell("Everything is deleted.");
    } });
}

// "Start talking": a guest with one character to talk with goes straight into a chat without a notebook (setup would
// offer no choice); otherwise the setup. Neither waits for the proof: start() does, in the chat, with the waking
// countdown showing. A visitor with a session kept is signed in once the proof is done (the app takes over).
const straightIn = () => ACC && SHOWN.length < 2 && (GUEST || !local(SESSION));
function toSetup() {
  if (straightIn()) { document.body.classList.add("guest"); start(false); return; }
  show("setup"); $("setup").scrollIntoView({ behavior: "smooth" });
}

// ---------------------------------------------------------------- 3. chat
let stick = true;                          // follow new messages unless the person scrolled up to read
window.addEventListener("scroll", () => {
  const el = document.documentElement;
  stick = el.scrollHeight - (window.scrollY + window.innerHeight) < 120;
  if (stick) $("newmsg").hidden = true;
}, { passive: true });
// Follows new messages while they're at the bottom; if they scrolled up to read, it stays put and offers a button.
function toBottom(force = false) {
  if (!force && !stick) { $("newmsg").hidden = false; return; }
  stick = true; $("newmsg").hidden = true;
  requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
}
function addLine(text, who) {
  const li = document.createElement("li"); li.className = who;
  if (who.startsWith("socrates")) li.dataset.who = NAME;
  if (text === "…") {
    li.classList.add("dots"); li.setAttribute("aria-label", `${NAME} is thinking`); for (let i = 0; i < 3; i++) li.append(document.createElement("span")); mood("thinking");
    setTimeout(() => { if (li.classList.contains("dots") && li.isConnected) li.append(Object.assign(document.createElement("em"), { className: "slow", textContent: "Thinking it over" })); }, 2500);
  }
  else li.textContent = text;
  $("log").append(li); toBottom(who === "me"); return li;
}
// A reply is shown at a reading pace as it arrives (the model sends it a sentence at a time, and fast), never more than
// about a second behind; at once with reduced motion or in a hidden tab.
const STILL = matchMedia("(prefers-reduced-motion: reduce)");
function revealer(li) {
  let target = "", at = 0, last = 0, raf = 0, waiters = [];
  const finish = () => { if (raf) cancelAnimationFrame(raf); raf = 0; last = 0; at = target.length; li.textContent = target; waiters.splice(0).forEach((f) => f()); };
  const tick = (now) => {
    const dt = last ? Math.min(now - last, 100) : 16; last = now;
    const cps = Math.max(110, (target.length - at) / 1.1);
    at = Math.min(target.length, at + Math.max(1, Math.round(cps * dt / 1000)));
    const sp = target.indexOf(" ", at); if (at < target.length) at = sp === -1 ? target.length : sp;   // whole words
    li.textContent = target.slice(0, at); toBottom();
    if (at < target.length) raf = requestAnimationFrame(tick); else finish();
  };
  return {
    to(t) { target = t; if (STILL.matches || document.hidden) { finish(); toBottom(); return; } if (!raf) raf = requestAnimationFrame(tick); },
    reset() { target = ""; finish(); },
    stop: finish,
    done() { if (document.hidden || !raf) { finish(); return Promise.resolve(); } return new Promise((ok) => { waiters.push(ok); setTimeout(finish, 4000); }); },
  };
}
const SPEAKER_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
function settle(li, text, cls = "socrates") {
  li.className = cls; li.textContent = text; li.removeAttribute("aria-label"); mood(null);
  document.querySelectorAll("#log .explain").forEach((b) => b.remove());   // only on the latest reply
  if (cls === "socrates") {
    const acts = document.createElement("div"); acts.className = "acts";
    if (speakOn) {
      const sp = document.createElement("button"); sp.className = "speak"; sp.type = "button"; sp.innerHTML = SPEAKER_ICON;
      sp.setAttribute("aria-label", "Read aloud"); sp.onclick = () => speak(text, sp); acts.append(sp);
    }
    const answered = !!document.querySelector("#log li.me");   // nothing to explain or step back from before they've spoken
    if (explainOn && explainMore && answered) {
      const b = document.createElement("button"); b.className = "explain"; b.type = "button"; b.textContent = "Explain";
      b.title = "Zoom in: say that again, step by step";
      b.onclick = () => explainLast(b); acts.append(b);
    }
    if (moveOnOn && answered) {              // zoom out: back to the bigger question this thread came from
      const m = document.createElement("button"); m.className = "explain moveon"; m.type = "button"; m.textContent = "Step back";
      m.title = "Zoom out: back to the bigger question"; m.onclick = () => moveOn(m); acts.append(m);
    }
    if (insightOn && answered && myTurns() >= 4) {                       // an outside reader's view of where they stand
      const g = document.createElement("button"); g.className = "explain insightb"; g.type = "button"; g.textContent = "Insight";
      g.title = "An outside view: what you're getting at, what has held, what's open"; g.onclick = () => insightNow(g); acts.append(g);
    }
    if (acts.childElementCount) li.append(acts);
  }
  toBottom();
}

// ---------------------------------------------------------------- voice
// Listening (Deepgram): the enclave hands out a short-lived token; the browser streams the microphone to Deepgram
// directly, and the words land in the box as they are recognised. Speaking (Amazon Polly): the enclave has a reply
// read aloud inside AWS and sends the audio through the encrypted channel, so no third party hears the replies.
// Replies are read on request, automatically after a dictated message, and throughout in Talk mode.
let voiceOn = false, speakOn = false, vtok = null, vtokUntil = 0, spokeLast = false;
let vtokWait = null;                        // one request at a time, shared by everyone waiting
async function voiceToken() {
  if (vtok && Date.now() < vtokUntil) return vtok;
  if (!vtokWait) vtokWait = (async () => {
    try {
      const r = await channel.send({ type: "voice_token" });
      if (!r.token) throw new Error(r.error || "voice unavailable");
      vtok = r.token; vtokUntil = Date.now() + (r.ttl - 30) * 1000; return vtok;
    } finally { vtokWait = null; }
  })();
  return vtokWait;
}

// A reply's audio as its records arrive ({audio, seg, end}): one or more parts, in order. A part's audio can come in
// pieces as it is made (Talk mode), so it can be played before it is whole.
function audioStream() {
  const parts = [], waiters = [];
  let done = false, failed = null, gen = 0;
  const wake = () => waiters.splice(0).forEach((w) => w());
  const wait = () => new Promise((ok) => waiters.push(ok));
  return {
    record(r) {
      if (r.reset) { parts.length = 0; gen++; wake(); return; }     // a fresh attempt after a restart: start over
      if (r.speak_error) failed = r.speak_error;
      else if (typeof r.audio === "string") {
        const p = parts[r.seg] || (parts[r.seg] = { chunks: [], ended: false, url: null });
        if (p.ended) return;
        if (r.audio) p.chunks.push(MCrypto.unb64(r.audio));
        if (r.end) p.ended = true;
      } else return;
      wake();
    },
    end() { done = true; wake(); },
    fail(e) { failed = failed || e.message; wake(); },
    get gen() { return gen; },
    async part(i) {                             // part i's audio, whole, or null once there are no more
      for (;;) {
        const p = parts[i];
        if (p && p.ended) return p.url || (p.url = URL.createObjectURL(new Blob(p.chunks, { type: "audio/mpeg" })));
        if (failed) throw new Error(failed);
        if (done) return null;
        await wait();
      }
    },
    async chunk(i, k, g) {                      // piece k of part i; null at the part's end; undefined: no more parts
      for (;;) {
        if (g !== gen) throw new Error("restarted");
        const p = parts[i];
        if (p && k < p.chunks.length) return p.chunks[k];
        if (p && p.ended) return null;
        if (failed) throw new Error(failed);
        if (done) return undefined;
        await wait();
      }
    },
  };
}

let speakerUsed = false;
const audioCache = new Map();               // reply -> its audio: made once (the whole reply in one voice), replayed at once
function audioFor(text) {
  if (!audioCache.has(text)) {
    const s = audioStream();
    channel.send({ type: "speak", text }, undefined, (r) => s.record(r))
      .then(() => s.end(), (e) => { s.fail(e); audioCache.delete(text); });   // a failed one can be tried again
    audioCache.set(text, s);
  }
  return audioCache.get(text);
}
function prefetch(text) { if (speakOn && speakerUsed && text) audioFor(text); }

const player = new Audio();                  // one element, reused: a phone lets a page play once a tap has started it
const VOICE_RATE = 1;                        // the voice at its own pace (1.1 sounded unreal)
player.defaultPlaybackRate = VOICE_RATE; player.preservesPitch = true;
let playing = 0, stopPlay = null;            // playing: bumped to stop whatever is playing
function playOne(url) {
  return new Promise((ok, fail) => {
    const end = () => { if (stopPlay === end) stopPlay = null; ok(); };
    stopPlay = end; player.onended = end; player.onerror = () => fail(new Error("playback"));
    player.src = url; player.playbackRate = VOICE_RATE; player.play().catch(fail);
  });
}
function stopSpeaking() {                   // the dictation mic and the speaker never run together
  playing++; player.pause(); if (stopPlay) stopPlay();
  document.querySelectorAll("#log .speak.on").forEach((b) => b.classList.remove("on"));
}
// Plays a reply's parts in order. False if it was stopped before the end. Where the browser can (Media Source with
// MP3), the audio plays as it arrives, all parts in one stream with no gap between them; else part by part, each once whole.
const MSource = window.ManagedMediaSource || window.MediaSource;
const canStream = !!(MSource && MSource.isTypeSupported && MSource.isTypeSupported("audio/mpeg"));
async function playAudio(s, me) {
  if (canStream) {
    const g = s.gen;
    try { return await playStreamed(s, me, g); }
    catch (e) {
      if (me !== playing) return false;
      if (e.message === "restarted") return playAudio(s, me);
      if (e.streamFailed) { player.removeAttribute("src"); return playParts(s, me); }   // Media Source refused it: part by part
      throw e;
    }
  }
  return playParts(s, me);
}
async function playParts(s, me) {
  for (let i = 0; ; i++) {
    const url = await s.part(i);
    if (me !== playing || mic) return false;    // stopped, or the dictation mic opened meanwhile: stay quiet
    if (url === null) return true;
    if (talkOn && !rec) talkState("speaking");
    await playOne(url);
    if (me !== playing) return false;
  }
}
async function playStreamed(s, me, g) {
  const first = await s.chunk(0, 0, g);         // nothing is set up until there is something to play
  if (me !== playing || mic) return false;
  if (first === undefined) return true;
  const ms = new MSource(), url = URL.createObjectURL(ms);
  player.disableRemotePlayback = true;          // Safari's ManagedMediaSource needs it
  const ended = new Promise((ok, fail) => {
    const end = () => { if (stopPlay === end) stopPlay = null; ok(); };
    stopPlay = end; player.onended = end; player.onerror = () => fail(Object.assign(new Error("playback"), { streamFailed: true }));
  });
  ended.catch(() => {});
  player.src = url;
  await new Promise((ok) => ms.addEventListener("sourceopen", ok, { once: true }));
  const sb = ms.addSourceBuffer("audio/mpeg");
  sb.mode = "sequence";                         // the parts follow each other, whatever their own timestamps
  const append = (b) => new Promise((ok, fail) => {
    sb.addEventListener("updateend", ok, { once: true });
    sb.addEventListener("error", () => fail(Object.assign(new Error("audio data"), { streamFailed: true })), { once: true });
    sb.appendBuffer(b);
  });
  let started = false;
  const race = (p) => Promise.race([p, ended]);
  try {
    for (let i = 0; ; i++) {
      for (let k = 0; ; k++) {
        const c = i === 0 && k === 0 ? first : await race(s.chunk(i, k, g));
        if (me !== playing || mic) return false;
        if (c === undefined) { if (ms.readyState === "open") ms.endOfStream(); await ended; return me === playing; }
        if (c === null) break;
        await race(append(c));
        if (me !== playing) return false;
        if (!started) { started = true; if (talkOn && !rec) talkState("speaking"); player.playbackRate = VOICE_RATE; player.play().catch(() => {}); }
      }
    }
  } finally { URL.revokeObjectURL(url); }
}
async function speak(text, btn) {
  speakerUsed = true;
  if (mic) stopDictation(true);
  const was = btn && btn.classList.contains("on");
  stopSpeaking();
  if (was) return;
  const me = playing;
  if (btn) btn.classList.add("on");
  try { await playAudio(audioFor(text), me); }
  catch (e) { if (me === playing) status(`Couldn't read it aloud. ${plain(e)}`); }
  if (btn && me === playing) btn.classList.remove("on");
  if (talkOn && me === playing && !busy) talkState("listening");
}

// Dictation. Words land in the box as they are recognised: finished phrases are kept, the phrase in progress is
// replaced as it changes. If the person edits the box, their text becomes the new start. Once a message is sent,
// nothing more is written into the box.
// No echo cancellation or voice processing: on phones they switch the audio to "call" mode (the phone then shows
// "call ended" when the mic stops). Playback always stops before the mic opens, so there is no echo to cancel.
const MIC = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
let mic = null;                              // {ws, rec, stream, base, done, live}
async function dictate() {
  if (mic) { stopDictation(true); return; }
  stopSpeaking();
  $("mic").classList.add("on"); $("mic").setAttribute("aria-label", "Stop listening");   // show it's listening at once
  try {
    // Recording starts the moment the mic is ready, before the connection to Deepgram is open: what is said in that
    // gap is held and sent first, so the first words aren't lost.
    const tokenP = voiceToken();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: MIC });
    const rec = new MediaRecorder(stream), held = [];
    const m = { ws: null, rec, stream, base: $("input").value ? $("input").value.replace(/\s*$/, " ") : "", done: "", live: true };
    rec.ondataavailable = (e) => { if (!e.data.size) return; if (m.ws && m.ws.readyState === 1) m.ws.send(e.data); else held.push(e.data); };
    rec.start(100);
    mic = m; $("mic").classList.add("on"); speakerUsed = true; spokeLast = true;
    const ws = m.ws = new WebSocket("wss://api.deepgram.com/v1/listen?mip_opt_out=true&model=nova-3&language=multi&interim_results=true&smart_format=true",
                                    ["bearer", await tokenP]);
    ws.onopen = () => {
      while (held.length) ws.send(held.shift());
      if (mic !== m) ws.send(JSON.stringify({ type: "CloseStream" }));   // stopped before the line opened: finish what was held
    };
    ws.onmessage = (msg) => {
      if (!m.live) return;
      const d = JSON.parse(msg.data); const alt = d.channel && d.channel.alternatives && d.channel.alternatives[0];
      if (!alt) return;
      if (d.is_final) { if (alt.transcript) m.done += alt.transcript + " "; $("input").value = m.base + m.done; }
      else $("input").value = m.base + m.done + alt.transcript;
      grow();
    };
    ws.onerror = () => status("Voice connection failed.");
    ws.onclose = () => { m.live = false; if (mic === m) stopDictation(false); };
  } catch (e) {
    if (mic) { try { mic.stream.getTracks().forEach((t) => t.stop()); } catch (_) { /* gone */ } }
    mic = null; $("mic").classList.remove("on"); $("mic").setAttribute("aria-label", "Speak instead of typing"); status(e.name === "NotAllowedError" ? "The microphone is blocked. Allow it in your browser's settings to speak." : `The microphone couldn't start. ${plain(e)}`);
  }
}
// tail: keep writing the last words that are still on their way (the mic button); false when the message is sent.
function stopDictation(tail) {
  const m = mic; mic = null; $("mic").classList.remove("on"); $("mic").setAttribute("aria-label", "Speak instead of typing");
  if (!m) return;
  m.live = !!tail; tailing = tail ? m : null;
  try { if (m.rec.state !== "inactive") m.rec.stop(); } catch (e) { /* already stopped */ }
  m.stream.getTracks().forEach((t) => t.stop());
  try { if (m.ws && m.ws.readyState === 1) m.ws.send(JSON.stringify({ type: "CloseStream" })); } catch (e) { /* closing */ }
  setTimeout(() => { m.live = false; try { if (m.ws) m.ws.close(); } catch (e) { /* closed */ } }, 1500);
  $("input").focus();
}
let tailing = null;
$("input").addEventListener("input", () => {     // the person typed or deleted: that is now the text
  if (mic) { mic.base = $("input").value; mic.done = ""; }
  if (tailing) { tailing.live = false; tailing = null; }
});
// ---------------------------------------------------------------- Talk: a spoken conversation, push to talk
// A call screen with one big button. Hold it to talk (Midwife's voice stops at once); let go and what was said is sent
// as a normal message (it shows in the log), and the reply is spoken. A quick tap locks the microphone open for a long
// thought; a second tap sends. Pressing while a reply is on its way skips its voice (the text still arrives). The
// microphone is open only while the person holds or locks it, so Midwife never hears itself.
const DG_TALK = "wss://api.deepgram.com/v1/listen?mip_opt_out=true&model=nova-3&language=multi&interim_results=true&smart_format=true";
const TAP_MS = 300;                                   // shorter than this: a tap, which locks the microphone open
let talkOn = false, wakeLock = null, busy = false;    // busy: a spoken turn is waiting for its reply
let rec = null, downAt = 0;                           // rec: the recording in progress {ws, mr, stream, heard, interim, held, locked}
function talkState(s) {
  document.body.dataset.talk = s || "";
  $("talk-state").textContent = { idle: "Hold to talk", recording: "Listening… let go to send", locked: "Listening… tap to send",
                                  thinking: "Thinking", speaking: "Speaking… hold to interrupt" }[s] || "";
  $("call-talk").setAttribute("aria-label", s === "locked" ? "Tap to send" : "Hold to talk");
  if (s === "thinking") { cue(true); caption(""); } else cue(false);
}
const CAPTION_MAX = 180;                              // the latest words; older ones fold into "…"
function caption(text, heard) {
  const c = $("call-caption");
  let t = text || "";
  if (t.length > CAPTION_MAX) { t = t.slice(-CAPTION_MAX); t = "…" + t.slice(t.indexOf(" ") + 1); }
  c.textContent = t; c.classList.toggle("heard", !!heard);
}

// The thinking cue: while the reply is on its way, a soft two-note chime every 1.8 s, so a hands-free listener knows
// they were heard and it's coming. Made in the page (Web Audio): no file, nothing fetched.
let actx = null, cueTimer = null;
function tone(freq, at, dur, vol) {
  const o = actx.createOscillator(), g = actx.createGain();
  o.type = "sine"; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(vol, at + 0.04); g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
  o.connect(g); g.connect(actx.destination); o.start(at); o.stop(at + dur + 0.05);
}
function cue(on) {
  if (!on) { clearInterval(cueTimer); cueTimer = null; return; }
  if (cueTimer || !actx) return;
  const chime = () => { const t = actx.currentTime + 0.02; tone(523.25, t, 0.4, 0.05); tone(783.99, t + 0.16, 0.55, 0.035); };
  chime(); cueTimer = setInterval(chime, 1800);
}
let callTimer = null;
function callClock(on) {
  clearInterval(callTimer); callTimer = null; $("call-time").textContent = "";
  if (!on) return;
  const t0 = Date.now();
  callTimer = setInterval(() => { const s = Math.floor((Date.now() - t0) / 1000); $("call-time").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; }, 1000);
}
function miniCall(on) {
  $("call").classList.toggle("mini", on); $("call-chat").setAttribute("aria-pressed", String(on));
  $("call-chat").setAttribute("aria-label", on ? "Back to the call" : "Show the chat");
  if (on) toBottom();
}
async function startTalk() {
  if (mic) stopDictation(false);
  stopSpeaking();
  talkOn = true; speakerUsed = true;
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); actx.resume(); } catch (e) { actx = null; }   // on the tap: a phone allows sound only then
  $("talk").setAttribute("aria-label", "Stop talking"); $("talk").title = "Stop talking"; $("talk").classList.add("on"); $("mic").hidden = true;
  // On a computer, voice stays on the chat page (the call shrinks to a bar); on a phone it takes the screen.
  miniCall(matchMedia("(min-width: 760px) and (pointer: fine)").matches); show("call"); document.body.classList.add("calling"); callClock(true); caption("");
  talkState(busy ? "thinking" : "idle");
  keepAwake();
  voiceToken().catch((e) => stopTalk(`Talk couldn't start. ${plain(e)}`));   // ready before the first press
}
function stopTalk(why) {
  if (!talkOn) return;
  talkOn = false; talkState(null); stopSpeaking();
  const r = rec; rec = null; if (r) dropRecording(r);
  $("talk").setAttribute("aria-label", "Talk aloud"); $("talk").title = "Talk aloud"; $("talk").classList.remove("on"); $("mic").hidden = !voiceOn;
  show("call", false); document.body.classList.remove("calling"); callClock(false);
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  if (why) notice(`${why} You can keep typing.`);
}
async function keepAwake() {                // the screen stays on while Talk is on: a locked phone stops the microphone
  try { wakeLock = navigator.wakeLock ? await navigator.wakeLock.request("screen") : null; } catch (e) { wakeLock = null; }
}
document.addEventListener("visibilitychange", () => { if (talkOn && document.visibilityState === "visible") keepAwake(); });

function dropRecording(r) {
  r.closed = true;
  try { if (r.mr && r.mr.state !== "inactive") r.mr.stop(); } catch (e) { /* stopped */ }
  if (r.stream) r.stream.getTracks().forEach((x) => x.stop());
  try { if (r.ws) r.ws.close(); } catch (e) { /* closed */ }
}
// Their turn: Midwife's voice stops, the microphone opens, and the words show as they are recognised. What is said
// before the line to Deepgram opens is held and sent first, so the first words aren't lost.
async function pressStart() {
  if (!talkOn || rec) return;
  stopSpeaking();
  const r = rec = { ws: null, mr: null, stream: null, heard: "", interim: "", held: [], locked: false, closed: false };
  talkState("recording"); caption("", true);
  try {
    const tokenP = voiceToken();
    const stream = r.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC });
    if (r.closed) { stream.getTracks().forEach((x) => x.stop()); return; }
    const mr = r.mr = new MediaRecorder(stream);
    mr.ondataavailable = (e) => { if (!e.data.size) return; if (r.ws && r.ws.readyState === 1) r.ws.send(e.data); else r.held.push(e.data); };
    mr.start(100);
    const ws = r.ws = new WebSocket(DG_TALK, ["bearer", await tokenP]);
    ws.onopen = () => { while (r.held.length) ws.send(r.held.shift()); if (r.sending) ws.send(JSON.stringify({ type: "CloseStream" })); };
    ws.onmessage = (msg) => {
      const d = JSON.parse(msg.data); const alt = d.channel && d.channel.alternatives && d.channel.alternatives[0];
      if (!alt) return;
      if (d.is_final) { if (alt.transcript) r.heard += alt.transcript + " "; r.interim = ""; } else r.interim = alt.transcript || "";
      if (rec === r || r.sending) caption((r.heard + r.interim).trim(), true);
    };
    ws.onclose = () => { if (r.done) r.done(); };
  } catch (e) {
    if (rec === r) rec = null;
    dropRecording(r);
    stopTalk(`The microphone couldn't start. ${plain(e)}`);
  }
}
// Let go (or the second tap): wait briefly for the last words, then send them as the turn.
async function pressEnd() {
  const r = rec; if (!r) return;
  rec = null; r.sending = true;
  try { if (r.mr && r.mr.state !== "inactive") r.mr.stop(); } catch (e) { /* stopped */ }
  if (r.stream) r.stream.getTracks().forEach((x) => x.stop());
  await new Promise((ok) => {
    r.done = ok; setTimeout(ok, 1500);
    try { if (r.ws && r.ws.readyState === 1) r.ws.send(JSON.stringify({ type: "CloseStream" })); else if (!r.ws || r.ws.readyState > 1) ok(); }
    catch (e) { ok(); }
  });
  dropRecording(r);
  const text = (r.heard + r.interim).trim();
  if (!talkOn) return;
  if (!text) { talkState(busy ? "thinking" : "idle"); return; }
  talkTurn(text);
}
async function talkTurn(text) {
  busy = true; talkState("thinking");
  const r = await send(text, "talk");
  busy = false;
  if (!talkOn) return;
  if (r.error || r.closed) { stopTalk(r.error ? `Talk stopped (${r.error}).` : ""); return; }
  if (rec) return;                                    // they're already talking again: its voice was skipped
  try { await r.played; }
  catch (e) { stopTalk(`Talk stopped: the reply couldn't be read aloud. ${plain(e)}`); return; }
  if (talkOn && !busy && !rec) talkState("idle");
}

function notice(text, action, run, cls = "") {   // from the service, not from the character; an optional action
  const li = document.createElement("li"); li.className = "notice" + (cls ? " " + cls : ""); li.textContent = text;
  if (action) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "link strong", textContent: action });
    b.onclick = () => { li.remove(); run(); }; li.append(" ", b);
  }
  $("log").append(li); toBottom(); return li;
}
// A request that failed in the middle of a reply: the dots go, and a notice says so in plain words.
function failed(li, what, e) { li.remove(); mood(null); return notice(`${what} ${plain(e)}`, null, null, "err"); }
async function explainLast(btn) {
  btn.remove(); $("send").disabled = true; stopSpeaking();
  const li = addLine("…", "socrates thinking");
  try { const r = await talk({ type: "explain" }); keep(r); explainMore = r.explain === true; settle(li, r.reply); li.classList.add("explained"); prefetch(r.reply); }
  catch (e) { failed(li, "Couldn't explain.", e); }
  if (!$("input").disabled) { $("send").disabled = false; $("input").focus(); }
}

async function moveOn(btn) {
  document.querySelectorAll("#log .explain").forEach((b) => b.remove()); $("send").disabled = true; stopSpeaking();
  const li = addLine("…", "socrates thinking");
  try { const r = await talk({ type: "move_on" }); keep(r); explainMore = r.explain === true; settle(li, r.reply); prefetch(r.reply); }
  catch (e) { failed(li, "Couldn't step back.", e); }
  if (!$("input").disabled) { $("send").disabled = false; $("input").focus(); }
}

async function insightNow(btn) {             // not the character: shown apart, and never read aloud
  btn.remove(); $("send").disabled = true; stopSpeaking();
  const li = addLine("…", "socrates thinking");
  try {
    const r = await talk({ type: "insight" }); keep(r);
    if (!r.reply) throw new Error(r.error || "nothing yet");
    // Shown on a sheet over the dialogue; the dialogue keeps a line that opens it again.
    li.className = "insight"; li.textContent = ""; mood(null);
    const again = document.createElement("button"); again.className = "link"; again.type = "button";
    again.textContent = "◇ An outside reader's note"; again.onclick = () => showInsight(r.reply);
    li.append(again); toBottom(); showInsight(r.reply);
  } catch (e) { failed(li, "Couldn't get an insight.", e); }
  if (!$("input").disabled) { $("send").disabled = false; $("input").focus(); }
}

// The first paragraph is the reading, set large; a line that starts with a label ("Held:", "Open:", "Probe next:")
// becomes a tile; the rest are plain lines.
function showInsight(text) {
  const body = $("insight-body"); body.innerHTML = "";
  text.replace(/\*\*/g, "").split(/\n+/).map((l) => l.trim()).filter(Boolean).forEach((line, i) => {
    line = line.replace(/^[-•]\s*/, "");
    const m = line.match(/^([A-Z][\w' ]{1,24}):\s+(.+)$/);
    const p = document.createElement("p");
    if (m) {
      p.className = "tile";
      const l = document.createElement("span"); l.className = "label" + (/held|strong/i.test(m[1]) ? " ok" : /open|probe|next|weak/i.test(m[1]) ? " open" : "");
      l.textContent = m[1]; p.append(l, m[2].replace(/^./, (c) => c.toUpperCase()));
    } else if (/^[^.?!]{2,40}:$/.test(line)) { p.className = "label"; p.textContent = line.slice(0, -1); }   // a heading
    else { p.className = body.querySelector(".said") ? "line" : "said"; p.textContent = line; }
    body.append(p);
  });
  $("insight-sheet").showModal();
}

// ---------------------------------------------------------------- surviving a server restart
// After every exchange the enclave sends a sealed copy of the dialogue (server/resume.py). The page can't read or
// change it; it only keeps it, and hands it back to a freshly verified enclave if the old one is gone. A dialogue
// without a notebook is also kept in this tab's sessionStorage, so a reload can continue it. A notebook dialogue
// isn't: its copy also needs the notebook's key, which the page keeps only in memory.
const SAVED = "midwife-resume";
let memoryChat = false, saved = null;      // saved: the latest sealed copy
function keep(res) {
  if (!res || !res.resume) return;
  saved = res.resume;
  if (!memoryChat) try { sessionStorage.setItem(SAVED, saved); if (GUEST) sessionStorage.setItem(GUEST_CHAT, "1"); } catch (e) { /* storage off: memory only */ }
  keepUnsaved();
}
function forget() { saved = null; try { sessionStorage.removeItem(SAVED); } catch (e) { /* nothing kept */ } }
const RESTARTED = /unknown session|decrypt failed|cut off|not_configured|no response|enclave unreachable|not started/;
const restarted = (e) => !e.code && (e.name === "TimeoutError" || RESTARTED.test(e.message));   // network failures: crypto.js names them

async function resumeOn(ch, blob) {
  const msg = { type: "resume", blob };      // the copy names its character; the enclave checks it
  if (memoryChat) msg.user_key = MCrypto.b64(me.key);
  const res = await ch.send(msg);
  channel = ch; keep(res); return res;
}
// Sends a message; if the server restarted, verifies the new enclave, continues the dialogue there, and sends again.
async function talk(obj, onDelta, onRecord) {
  if (histOn() && (HIST_OPS.includes(obj.type) || /^piece(_opinion|_publish)?$/.test(obj.type))) obj = await withIndex(obj, me.userId);   // drafts go in the chat's record
  const res = await talkOnce(obj, onDelta, onRecord);
  await histKeep(res);
  if (res.history_error) status(`Your chat history wasn't updated: ${res.history_error}`);
  return res;
}
async function talkOnce(obj, onDelta, onRecord) {
  try { return await channel.send(obj, onDelta, onRecord); }
  catch (e) { if (!saved || !restarted(e)) throw e; }
  status("The server restarted. Picking up where you left off…");
  try { await attest(); }
  catch (e) {                              // asleep: the copy is kept, to try again later; anything else is a failed proof
    status("");
    if (e.proof) { $("badge").className = "badge bad"; $("badge-text").textContent = "Not sealed: don't use"; $("badge-text").dataset.short = "Not sealed"; cantResume(e); }
    throw e;
  }
  try { await resumeOn(await MCrypto.openChannel(enclaveKey, C.apiBase, memoryChat ? me.userId : null), saved); }
  catch (e) { status(""); if (e.code) cantResume(e); throw e; }
  status("");
  if (onDelta) onDelta(null);              // a fresh attempt: drop what the lost one had shown
  if (onRecord) onRecord({ reset: true });
  return channel.send(obj, onDelta, onRecord);
}
// Honest and simple: say it couldn't continue, and offer a fresh start. What was said stays on screen to copy.
function cantResume(e) {
  forget(); stopTalk();
  notice(`This conversation couldn't be continued. ${plain(e)} What you wrote is still above, to copy.`);
  const b = document.createElement("button"); b.textContent = "Start a fresh conversation"; b.className = "ghost";
  b.onclick = () => { if (APP) { newChat(); return; } channel = null; if (straightIn()) { start(false); return; } show("chat", false); document.body.classList.remove("talking"); show("setup"); };
  const li = document.createElement("li"); li.className = "notice"; li.append(b); $("log").append(li); toBottom(true);
  $("input").disabled = true; $("send").disabled = true;
}
function ready(res) {
  explainOn = res.explain === true; moveOnOn = res.move_on === true; insightOn = res.insight === true;
  voiceOn = res.voice === true && !!window.MediaRecorder; $("mic").hidden = !voiceOn;
  speakOn = res.speak === true;
  $("talk").hidden = !(voiceOn && speakOn && navigator.mediaDevices);
  if (voiceOn) voiceToken().catch(() => {});      // ready before the first press
}
// On load: a dialogue this tab was having (no notebook) continues. Returns true if it did.
async function resumeSaved() {
  let blob = null, guestChat = false;
  try { blob = sessionStorage.getItem(SAVED); guestChat = sessionStorage.getItem(GUEST_CHAT) === "1"; } catch (e) { /* storage off */ }
  if (!blob) return false;
  if (ACC && MCrypto.session && guestChat) return false;   // a guest's chat, signed in since: carried into the account
  if (ACC && !MCrypto.session) {             // a guest's chat, reloaded: it goes on (and is carried at sign-in)
    if (!guestChat) return false;
    GUEST = true; MCrypto.guest = device(); document.body.classList.add("guest"); $("choose").textContent = "Start talking";
    document.documentElement.classList.remove("returning");
  }
  memoryChat = false; show("save-chat", false);
  if (ACC && !GUEST) { document.body.classList.add("signed"); accountLine(); await enterApp(true); }
  try {
    const res = await resumeOn(await MCrypto.openChannel(enclaveKey, C.apiBase, null), blob);
    pickChar(res.character);
    show("chat"); $("log").innerHTML = ""; document.body.classList.add("talking");
    for (const [who, text] of res.log || []) { if (who === "me") addLine(text, "me"); else settle(addLine("", "socrates"), text); }
    ready(res);
    if (res.closed) { $("input").disabled = true; $("send").disabled = true; }
    else $("input").focus();
    return true;
  } catch (e) {
    forget(); status(`Your earlier conversation couldn't be continued. ${plain(e)} You can start a fresh one.`);
    return false;
  }
}

// "Argue with this" on a published piece (read.html) opens here as ?from=<id>: the next new chat opens from that
// piece (kept through sign-in), and the chat remembers it, so a piece published from it is built on that one.
const PEN = "ayigora-pen", FROM_KEY = "ayigora-from", FROM_CHATS = "ayigora-from-chats";
let fromPiece = null, curFrom = null;     // the piece the next new chat opens from {id, title, text}; this chat's {id, title}
const fromChats = (() => { try { return JSON.parse(localStorage.getItem(FROM_CHATS) || "{}"); } catch (e) { return {}; } })();
const fromReady = (async () => {
  let id = QUERY.get("from");
  try { if (id) sessionStorage.setItem(FROM_KEY, id); else id = sessionStorage.getItem(FROM_KEY); } catch (e) { /* this load only */ }
  if (!/^[A-Za-z0-9_-]{22}$/.test(id || "")) return;
  try {
    const r = await fetch(C.pieces ? `${C.pieces}${id}.json` : `${C.apiBase}/api/piece/${id}`, { cache: "no-cache" });
    if (!r.ok) throw new Error(r.status);
    const rec = await r.json();
    const t = rec.text || "", h = t.match(/^#+\s*(.+)$/m), me = t.match(/^Me:\s*(.+)$/m);   // as relay storage._title
    fromPiece = { id, text: t, title: ((h && h[1]) || (me && me[1]) || "a shared conversation").trim().slice(0, 80) };
  } catch (e) { try { sessionStorage.removeItem(FROM_KEY); } catch (e2) { /* ignore */ } }
})();
function introFrom() {                    // a new chat that will open from a piece says so before it starts
  if (fromPiece && !$("intro").hidden) $("intro-q").textContent = `Arguing with “${fromPiece.title}”. Say what you make of it.`;
}
fromReady.then(() => introFrom());
function fromCard(p) {
  const li = document.createElement("li"); li.className = "notice from-card";
  const a = Object.assign(document.createElement("a"), { href: `read#${p.id}`, target: "_blank", textContent: p.title });
  li.append("Arguing with ", a); $("log").append(li);
}

// A chat with nothing to remember yet opens on the character's fixed line, shown at once (config.js "opening"; the
// enclave's own line, from the pack, wins if they differ). A notebook's chat opens on a line written for it.
let opening = null;                        // the start request in flight: a message sent meanwhile waits for it
function start(memory) { opening = startOnce(memory); return opening.finally(() => { opening = null; }); }
async function startOnce(memory) {
  startFailed = null; walled = false; document.body.classList.remove("walled");
  show("setup", false); show("chat"); show("intro", false); $("log").innerHTML = ""; document.body.classList.add("talking");
  await fromReady;
  const from = fromPiece; fromPiece = null; curFrom = from ? { id: from.id, title: from.title } : null;
  if (from) { try { sessionStorage.removeItem(FROM_KEY); } catch (e) { /* ignore */ } fromCard(from); }
  forget(); outPieces = {}; memoryChat = memory; unsaved = false; keptHere = false; show("save-chat", false); if (!APP) show("unsaved", false);
  $("input").disabled = false; fresh(true);   // they can type (and send) while the opening comes
  const fixed = !from && (!memory || (me && me.create)) && char.opening;
  const wait = fixed ? addLine(char.opening, "socrates") : addLine("…", "socrates thinking");
  $("send").disabled = !fixed; if (fixed && !TOUCH) $("input").focus();
  if (!(await proofReady)) { failed(wait, "Couldn't start:", { message: "this server couldn't prove what it runs. Tap the warning above to see why" }); return false; }
  try {
    channel = await MCrypto.openChannel(enclaveKey, C.apiBase, memory ? me.userId : null);
    const msg = { type: "start", character: char.id, memory, today: new Date().toLocaleDateString("en-CA") };
    if (TEST) msg.test = true;
    if (memory) Object.assign(msg, { user_key: MCrypto.b64(me.key), create: me.create, share_diary: $("exp-share").checked });
    if (memory && APP) msg.history = histMode;   // where this chat's sealed history goes
    if (from) msg.piece = from.text;
    let res;
    try { res = await channel.send(msg); }
    catch (e) {                            // the last chat's save made the memory meanwhile: open it instead
      if (e.code !== "exists" || !memory) throw e;
      me.create = false; msg.create = false;
      channel = await MCrypto.openChannel(enclaveKey, C.apiBase, me.userId); res = await channel.send(msg);
    }
    keep(res); ready(res); chatId = res.chat || null;
    if (from && chatId) { fromChats[chatId] = curFrom; try { localStorage.setItem(FROM_CHATS, JSON.stringify(fromChats)); } catch (e) { /* this visit only */ } }
    if (memory && !APP) me.create = false;   // (the app keeps a new notebook "new" until it's first saved)
    settle(wait, res.reply); $("send").disabled = false; $("input").focus();
    return true;
  } catch (e) {
    channel = null; $("send").disabled = false;
    if (e.code === "paywall" || e.code === "cap") { wait.remove(); mood(null); paywalled(); return false; }
    startFailed = { memory }; wait.remove(); mood(null);
    notice(`Couldn't start. ${plain(e)}`, "Try again", () => start(memory), "err");
    return false;
  }
}

// A fresh chat, before the person's first message: three starters that only fill the box, and the two rules. No
// starters in a chat opened from a piece (it has its subject), and neither while the passphrase card is up.
function fresh(on) {
  const lock = !$("intro").hidden && !$("lock").hidden, arguing = !!fromPiece || !!$("log").querySelector(".from-card");
  show("starters", on && !lock && !arguing); show("rules-line", on && !lock);
}
document.querySelectorAll("#starters button").forEach((b) => { b.onclick = () => {
  const t = $("input"); t.value = b.textContent + ": "; grow(); t.focus(); t.setSelectionRange(t.value.length, t.value.length);
}; });

let unsent = null;                         // { text, me, li }: the last message whose reply was interrupted
let startFailed = null;                    // { memory }: the chat couldn't start; the next send starts it first
let replying = false;                      // a reply is on its way: Enter waits (the text stays in the box)
function hold() { const b = $("send"); b.classList.remove("nudge"); void b.offsetWidth; b.classList.add("nudge"); }
async function say(ev) {
  ev.preventDefault();
  const voiced = spokeLast; spokeLast = false;
  if (mic) stopDictation(false);
  if (tailing) { tailing.live = false; tailing = null; }
  const text = $("input").value.trim();
  if (!text) return;
  if (replying || (!channel && $("send").disabled && !startFailed)) { hold(); return; }   // a reply or the opening is on its way: kept in the box
  if (walled) { guestDone(); return; }      // past the guest wall: the card again, no request
  replying = true;                         // a second Enter meanwhile waits too
  try {
    if (!APP && !channel && startFailed && !(await start(startFailed.memory))) return;   // it couldn't start: again, first
    if (APP && !channel && !opening && !(await begin())) return;   // a new chat's first message: unlock and start first
    if (!channel && opening && !(await opening)) return;   // the opening is on its way: this message goes right after
  } finally { replying = false; }
  $("input").value = ""; grow();
  if (talkOn) {                            // typed during Talk: a turn like a spoken one
    if (!busy) { stopSpeaking(); talkTurn(text); }
    else $("input").value = text;          // still waiting for the last reply: kept in the box to send after
    return;
  }
  await send(text, voiced ? "voiced" : "typed");
}
// Sends a message and shows the reply as it streams. how: "typed"; "voiced" (dictated: the reply is read aloud); or
// "talk" (Talk mode: the reply's audio comes with it and starts at once). Returns {error}, {closed} or {played}.
async function send(text, how) {
  replying = true;
  try { return await sendOnce(text, how); } finally { replying = false; }
}
async function sendOnce(text, how) {
  $("send").disabled = true; visit("chat"); sent(); fresh(false);
  document.querySelectorAll("#log .acts").forEach((a) => a.remove());   // the chips go as soon as they send
  if (unsent && unsent.text === text) { unsent.li.remove(); }   // sent again: its bubble is already there
  else addLine(text, "me");
  const mine = unsent && unsent.text === text ? unsent.me : $("log").lastElementChild;
  unsent = null;
  const li = addLine("…", "socrates thinking");
  const audio = how === "talk" ? audioStream() : null, out = {};
  if (audio) { stopSpeaking(); out.played = playAudio(audio, playing); out.played.catch(() => {}); }
  let shown = "";
  const rev = revealer(li);
  try {
    explainMore = true;
    const res = await talk(audio ? { type: "say", text, speak: true } : { type: "say", text }, (delta) => {
      if (delta === null) { shown = ""; rev.reset(); return; }
      if (!shown) { li.className = "socrates live"; li.removeAttribute("aria-label"); li.textContent = ""; mood(null); }
      shown += delta; rev.to(shown);
      if (audio && talkOn) caption(shown);
    }, audio && ((r) => audio.record(r)));
    if (audio) audio.end();
    if (memoryChat) unsaved = true;
    keep(res); touchChat();
    await rev.done();                       // kept first: a reload meanwhile loses nothing
    if (res.reply) settle(li, res.reply); else { li.remove(); mood(null); }   // closed: a notice, no reply
    if (res.reply && res.reflection_ready && myTurns() >= PIECE_MIN) reflectionReady();   // the outside reader judged it ready
    if (audio) { if (res.reply) { audioCache.set(res.reply, audio); out.reply = res.reply; out.audio = audio; } }   // the speaker replays it
    else if (how === "voiced" && speakOn && !mic) speak(res.reply, li.querySelector(".speak"));   // never over an open mic
    else prefetch(res.reply);
    if (res.warning) notice(res.warning);
    if (res.closed) { $("input").disabled = true; $("send").disabled = true; out.closed = true; return out; }
    const t = res.timing_ms;
    if (t && res.reply) li.title = `First words ${(t.first_words / 1000).toFixed(1)}s · done ${(t.done / 1000).toFixed(1)}s`;   // the reply's info, on hover
  } catch (e) {
    if (audio) audio.fail(e);
    if (e.code === "signin") {             // a guest's free conversation is used
      li.remove(); mine.remove(); $("input").value = text; out.error = e.message; $("send").disabled = false; guestDone();
      return out;
    }
    if (e.code === "cap" || e.code === "paywall") {     // the plans card, at the end of the chat; what they wrote stays in the box
      li.remove(); mine.remove(); $("input").value = text; out.error = e.message; $("send").disabled = false;
      paywalled();
      return out;
    }
    rev.stop(); if (shown) settle(li, shown + "…"); else li.remove();
    mood(null);
    const n = notice(`The reply was cut off. ${plain(e)}`, "Send again", () => $("say").requestSubmit(), "err");
    $("input").value = text; grow(); unsent = { text, me: mine, li: { remove: () => { n.remove(); if (shown) li.remove(); } } }; out.error = e.message;
  }
  if (!$("input").disabled) { $("send").disabled = false; if (how !== "talk") $("input").focus(); }
  return out;
}

// ---------------------------------------------------------------- 4. end
// Where a chat ended, as the person reads it: a title, then the parts the summary names ("You brought:", "Still
// open:" and the like) as labelled sections, lists as lists. Whatever the model's formatting, nothing raw shows: no
// "Title:", no "**", no "- " markers.
function pageParts(text) {
  const lines = String(text || "").replace(/\*\*|__/g, "").split("\n").map((l) => l.replace(/^#+\s*/, "").trim());
  const title = (lines.find(Boolean) || "").replace(/^title\s*[:\-–]\s*/i, "").replace(/^["“]|["”]$/g, "");
  const parts = []; let cur = null;
  for (const l of lines.slice(lines.findIndex(Boolean) + 1)) {
    if (!l) continue;
    const head = l.match(/^([A-Z][A-Za-z' ]{2,40}):\s*(.*)$/), item = l.match(/^(?:[-•*]|\d+[.)])\s+(.*)$/);
    if (head) { cur = { label: head[1].trim(), items: [], text: head[2] ? [head[2]] : [] }; parts.push(cur); }
    else if (item) { if (!cur) { cur = { label: "", items: [], text: [] }; parts.push(cur); } cur.items.push(item[1]); }
    else { if (!cur || cur.items.length) { cur = { label: "", items: [], text: [] }; parts.push(cur); } cur.text.push(l); }
  }
  return { title, parts };
}
function drawPage(text) {
  const { title, parts } = pageParts(text), box = $("page");
  $("page-title").textContent = title; box.replaceChildren();
  for (const p of parts) {
    const sec = document.createElement("section");
    if (/still open|open question/i.test(p.label)) sec.className = "open";
    if (p.label) sec.append(Object.assign(document.createElement("h4"), { textContent: p.label.replace(/^./, (c) => c.toUpperCase()) }));
    if (p.text.length) sec.append(Object.assign(document.createElement("p"), { textContent: p.text.join(" ") }));
    if (p.items.length) { const ul = document.createElement("ul"); for (const i of p.items) ul.append(Object.assign(document.createElement("li"), { textContent: i })); sec.append(ul); }
    box.append(sec);
  }
  return title;
}
async function end() {
  stopTalk();
  const exchanges = myTurns();
  $("ended-meta").textContent = `${new Date().toLocaleDateString(undefined, { day: "numeric", month: "long" })} · ${exchanges} exchange${exchanges === 1 ? "" : "s"}`;
  const log = $("convo-log"); log.replaceChildren(); $("convo").open = false;   // the conversation stays readable after the end
  for (const li of $("log").querySelectorAll("li.me, li.socrates:not(.dots)"))
    log.append(Object.assign(document.createElement("li"), { className: li.classList.contains("me") ? "me" : "them", textContent: li.firstChild ? li.firstChild.textContent : li.textContent }));
  show("convo", log.childElementCount > 0);
  $("page-title").innerHTML = '<span class="skel-line w60"></span>';
  $("page").innerHTML = '<span class="skel-line"></span><span class="skel-line"></span><span class="skel-line w80"></span>';
  $("page-box").setAttribute("aria-busy", "true"); show("page-box"); $("page-status").textContent = "Writing up where this ended…";
  ["again", "share-end", "page-download"].forEach((id) => { $(id).disabled = true; });
  show("refl-box", false); show("exp-saved", false);
  show("chat", false); show("ended"); document.body.classList.remove("talking"); document.body.classList.add("ending"); scrollTo(0, 0);
  mood("thinking");
  let res;
  try { res = await talk({ type: "end", training: false }); }
  catch (e) { mood(null); $("page-status").textContent = `Couldn't finish. ${plain(e)}`; $("again").disabled = false; return; }
  mood(null); ["again", "share-end", "page-download"].forEach((id) => { $(id).disabled = false; });
  if (res.retry) {                         // the notebook couldn't be updated: the dialogue stays open, to end again
    show("ended", false); show("chat"); document.body.classList.remove("ending"); document.body.classList.add("talking");
    notice(`${NAME}'s memory wasn't updated. Nothing is lost: press "End and sum up" again in a moment.`, null, null, "err");
    return;
  }
  forget(); unsaved = false; keepUnsaved();
  pageText = res.page; $("page-box").removeAttribute("aria-busy");
  $("page-status").textContent = res.experience_error ? `${NAME}'s memory wasn't updated this time.` : "";
  const title = res.page ? drawPage(res.page) : "";
  if (!res.page) { $("page-title").textContent = "Nothing to sum up yet"; $("page").innerHTML = ""; $("page").append(Object.assign(document.createElement("p"), { textContent: "Say a little more next time, and this is where it lands." })); }
  show("page-download", !!res.page);
  reflOffer();
  show("exp-saved", !!res.saved);
  show("inapp-tip", INAPP && !account);
  const tip = !!res.saved && PHONE && !INAPP && !local("ayigora-install-tip");   // once: an installed app keeps its sign-in
  show("install-tip", tip); if (tip) local("ayigora-install-tip", "1");
  if (res.saved && me) me.create = false;
  touchChat(title);
}
// The reflection, the best thing the product makes, is the end's main follow-on (not a tab inside Share): written in
// place, its stages said as it goes, and read here. Publishing or a private link still go through Share.
function reflOffer() {
  const p = outPieces.essay, enough = myTurns() >= PIECE_MIN;
  show("refl-box", enough || !!p);
  show("refl-go", !p); $("refl-go").disabled = false; show("refl-stage", false);
  show("refl-piece", !!p); show("refl-acts", !!p);
  $("refl-h").textContent = p ? "Your reflection" : "Write this up"; show("refl-note", !p);
  if (p) drawPiece($("refl-piece"), p.text, "essay", NAME);
}
async function reflWrite() {
  $("refl-go").disabled = true; show("refl-go", false); show("refl-stage"); $("refl-stage").textContent = "Starting…";
  try {
    const r = await talk({ type: "piece", kind: "essay" }, undefined, (rec) => { if (STAGES[rec.stage]) $("refl-stage").textContent = STAGES[rec.stage]; });
    if (!r.piece) throw new Error(r.error || "nothing came back");
    outPieces.essay = { text: r.piece, final: r.final === true };
  } catch (e) { $("refl-stage").textContent = `Couldn't write it. ${plain(e)}`; show("refl-go"); $("refl-go").disabled = false; $("refl-go").textContent = "Try again"; return; }
  reflOffer(); $("refl-box").scrollIntoView({ block: "start", behavior: STILL.matches ? "auto" : "smooth" });
}
$("refl-go").onclick = reflWrite;
$("refl-pdf").onclick = () => { const p = outPieces.essay; if (p) printPiece(p.text, "essay", NAME, "out"); };
$("refl-pub").onclick = () => { openShare(); document.querySelector('input[name="out-kind"][value="essay"]').checked = true; outShow(); };

// ---------------------------------------------------------------- the app (signed in)
// A chat straight away, with the character picked from the menu at the top (the last one used). The notebook is the
// default: the passkey opens it at the first need (the first message, a past chat, or "Unlock"), never before.
// Past chats are listed beside the dialogue, each sealed on its own (server/enclave.py, "chat history"), and any of
// them can be continued: the enclave starts a new dialogue from its sealed record.
let APP = false, noNb = false;
// Where chat history is kept: "host" (by us, sealed) or "device" (this browser). The notebook keeps the setting
// (sealed, so it follows the person); this browser remembers it too, for chats before a notebook's first save.
const HIST_MODE = "ayigora-history";
let histMode = local(HIST_MODE) === "device" ? "device" : "host";
let chats = [], chatId = null;             // the sidebar ({id, title, updated, character}, newest first); the open chat
const LAST_CHAR = "ayigora-char";
const HIST_OPS = ["say", "move_on", "save", "end"];
const b64key = () => MCrypto.b64(idCache.key);
const uidFor = (cid) => MCrypto.characterId(idCache.base, cid);

// Device-only history: the sealed records in this browser's IndexedDB, keyed "<notebook id>/index" and "<id>/<chat>".
const idb = (() => {
  let db = null;
  const open = () => db || (db = new Promise((ok, no) => {
    const r = indexedDB.open("ayigora", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("history");
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  }));
  const tx = async (mode, fn) => { const d = await open(); return new Promise((ok, no) => {
    const t = d.transaction("history", mode), q = fn(t.objectStore("history"));
    t.oncomplete = () => ok(q.result); t.onerror = () => no(t.error);
  }); };
  return { get: (k) => tx("readonly", (s) => s.get(k)), put: (k, v) => tx("readwrite", (s) => s.put(v, k)),
           drop: (prefix) => tx("readwrite", (s) => s.delete(IDBKeyRange.bound(prefix, prefix + "￿"))) };
})();
// What a message about a notebook's history carries: the host fetches the sealed index (by us), or the page sends its
// own (this device).
async function withIndex(msg, uid) {
  if (histMode === "device") return { ...msg, index: (await idb.get(uid + "/index")) || "" };
  return { ...msg, _host: { ...msg._host, history: true } };
}
const histOn = () => APP && memoryChat && me;
async function histKeep(res) {             // this device: keep the sealed chat and index the enclave sent back
  const h = res && res.history_put;
  if (!h || !me) return;
  await idb.put(`${me.userId}/${h.chat}`, h.blob); await idb.put(`${me.userId}/index`, h.index);
}

async function enterApp(resumed) {
  APP = true; document.body.classList.add("app");
  $("set-nb").append($("nb-tools")); $("older").append($("exp-form")); show("exp-form", false);   // settings hold them
  show("exp-delete-all", false);            // one delete for chats and memory, under Chats
  document.querySelector(`input[name="hist-mode"][value="${histMode}"]`).checked = true;
  PRF = await prfReady;
  await loadWraps();
  const k = await devKey.get();             // this device opened it before: nothing to ask again
  if (k) { try { await opened(k, null); } catch (e) { idCache = null; me = null; } }
  renderChats();
  const carried = takeCarry();              // a guest's chat from before signing in: it becomes this account's
  if (carried) { await carryIn(carried); return; }
  if (!resumed) newChat(local(LAST_CHAR));
}

// The chats' lock, at the first chat that would be kept (never before, and never set by sending a message): Face ID
// (a passkey with PRF) where the browser has it, else six suggested words, which are also the way in on a device or
// browser without the passkey. One key opens everything (crypto.js, "one notebook key, several passkeys").
let PRF = false, ppMode = false;           // ppMode: the person chose the passphrase over Face ID on this card
const prfReady = MCrypto.prfMaybe().then((v) => v && !INAPP).catch(() => false);
const FACE = (() => {                       // what the device calls its passkey unlock
  const ua = navigator.userAgent;
  return /iPhone|iPad/.test(ua) ? "Face ID" : /Macintosh/.test(ua) ? "Touch ID" : /Android/.test(ua) ? "your fingerprint"
    : /Windows/.test(ua) ? "Windows Hello" : "a passkey";
})();
const cap1 = (t) => t.replace(/^./, (c) => c.toUpperCase());
function intro() {                         // a new chat: who is here, and (locked) how the chats open
  show("intro"); $("intro-q").textContent = char.quote ? `“${char.quote}”` : ""; introFrom();
  const pass = wraps.some((w) => w.kind === "passphrase"), pk = wraps.some((w) => w.kind === "passkey");
  const setup = !pass && !pk, locked = !idCache && !noNb, inp = $("pp-in");
  document.body.classList.toggle("locked", !idCache && !setup);
  show("lock", locked); show("unlock-side", !idCache); show("locked-note", !idCache && !setup);
  $("unlock-side").lastChild.textContent = setup ? " Keep your chats" : " Unlock your chats";
  const usePk = !ppMode && (setup ? PRF : pk);
  $("lock-title").textContent = setup ? (carrying ? "Keep this chat" : "Keep your chats private") : "Unlock your chats";
  $("lock-text").textContent = setup
    ? (usePk ? `Only you can open your chats, not us. ${cap1(FACE)} locks them to you.`
             : "Only you can open your chats, not us. These six words unlock them: save them in your password manager, because we can't reset them.")
    : usePk ? `Use ${FACE} to open your chats on this device.` : "Type your passphrase to open your chats on this device.";
  show("pk-new", setup && usePk); $("pk-new").textContent = `Use ${FACE}`;
  show("pk-go", !setup && usePk); $("pk-go").textContent = `Unlock with ${FACE}`;
  show("pp-form", !usePk); show("pp-tools", setup && !usePk);
  $("pk-error").textContent = ""; $("pp-user").value = account ? account.email : "";
  inp.type = setup ? "text" : "password"; inp.autocomplete = setup ? "new-password" : "current-password";
  if (setup && !inp.value && !ownPass) inp.value = suggestPass();
  if (!setup) inp.value = "";
  $("pp-label").textContent = setup ? (ownPass ? "Your passphrase (at least 12 characters)" : "Your six words") : "Your passphrase";
  $("pp-go").textContent = setup ? (ownPass ? "Use this passphrase" : "I've saved them") : "Unlock";
  const alt = setup ? PRF : pk && pass;     // the other way in, where there is one
  show("pp-alt", alt); $("pp-alt").textContent = usePk ? "Use a passphrase instead" : `Use ${FACE} instead`;
  show("pp-forgot", !setup); $("pp-forgot").textContent = pass ? "Forgot it?" : "Can't use it?";
  $("no-nb").textContent = carrying ? "Not now (this chat won't be kept)" : "Not now";
  if (carrying) { show("intro", false); $("log").after($("lock")); } else $("intro-q").after($("lock"));   // a carried chat: under it
}
// A suggested passphrase: six random words from the EFF short list (words.js), about 62 bits: nothing practical to guess.
const suggestPass = () => Array.from(crypto.getRandomValues(new Uint16Array(6)), (x) => WORDS[x % WORDS.length]).join("-");
let ownPass = false;
function nudge() {                          // Send before the lock is chosen: the card says so; the message stays
  $("lock").classList.remove("nudge"); void $("lock").offsetWidth; $("lock").classList.add("nudge");
  $("pk-error").textContent = wraps.length ? "Unlock your chats first: your message is kept." : "Choose how to keep your chats first, or Not now: your message is kept.";
  $("lock").scrollIntoView({ block: "center", behavior: "smooth" });
}

function chatView() {                      // an empty dialogue on screen
  if (APP && channel && memoryChat && unsaved) {
    const ch = channel, mine = keptHere, nb = me;
    ch.send({ type: "save" }).then((r) => { if (!r.retry && mine) local(UNSAVED, null); if (r.saved && nb) nb.create = false; }).catch(() => {});
  }
  stopTalk(); channel = null; chatId = null; forget(); closeDrawer(); walled = false; startFailed = null; document.body.classList.remove("walled");
  show("setup", false); show("ended", false); show("paywall", lapsed); show("settings", false);
  document.body.classList.remove("ending"); document.body.classList.add("talking");
  show("chat"); $("log").innerHTML = ""; show("intro", false); fresh(false);
  $("input").disabled = false; $("send").disabled = false; show("save-chat", false);
}
async function newChat(id) {
  const was = char.id;
  pickChar(SHOWN.some((c) => c.id === id) ? id : SHOWN.some((c) => c.id === char.id) ? char.id : SHOWN[0].id); local(LAST_CHAR, char.id);
  chatView(); intro(); renderChats(); fresh(true);
  if (idCache && (was !== char.id || !me)) await nbFor();
  if (idCache || noNb) start(!noNb);
}
async function nbFor() {                   // this character's notebook, with the key from the passkey (or passphrase)
  me = { userId: await uidFor(char.id), key: idCache.key, create: false };
  try { applySettings((await expCall({ type: "experience_view" })).settings); }
  catch (e) { if (e.code !== "no_notebook") throw e; me.create = true; }
}
// One notebook key, several passkeys (web/crypto.js): the account's wrapped keys, as the host lists them
// ({id, nb, kind, label, created}); none of them opens without its passkey (or passphrase).
let wraps = [];
const keysCall = (body) => accountCall("/api/keys", body);
async function loadWraps() { try { wraps = (await keysCall({ op: "list" })).keys; } catch (e) { /* kept as it was */ } }
function deviceLabel(u) {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua) ? "iPhone or iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac"
    : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "a device";
  return u.passphrase ? "Passphrase" : u.other ? `Another device (first used on ${os})` : `Passkey on ${os}`;
}
async function saveWrap(u, k) {            // this passkey (or passphrase) opens notebook k from now on
  await keysCall({ op: "put", id: u.cred, wrap: await MCrypto.wrapK(u, k), nb: await MCrypto.notebookTag(k),
                   kind: u.passphrase ? "passphrase" : "passkey", label: deviceLabel(u) });
  await loadWraps();
}
async function openWith(u) {               // the notebook key this passkey (or passphrase) opens
  const w = (await keysCall({ op: "get", id: u.cred })).wrap;
  if (w) {
    try { return await MCrypto.unwrapK(u, w); }
    catch (e) { throw new Error(u.passphrase ? "That passphrase doesn't open your chats. Check for a typo." : `This ${FACE === "a passkey" ? "passkey" : FACE} couldn't open your chats.`); }
  }
  if (!u.passphrase && wraps.some((x) => x.kind === "passkey"))
    throw new Error("This passkey doesn't open chats on this account (was it removed?). Use one that does, or your passphrase.");
  const k = await MCrypto.legacyK(u);      // a notebook from before wrapping (or a first passphrase) keeps its key
  await saveWrap(u, k);
  return k;
}
// Unlocks: with the passphrase ("pass"; the first time, it sets it), with a passkey ("get"), or sets up a new passkey
// ("new", the first time only). True if open.
async function unlock(kind) {
  $("pk-error").textContent = "";
  try {
    if (kind === "new") {                   // the first lock: Face ID, over a fresh random key
      await loadWraps();
      if (wraps.length) { intro(); throw new Error("Your chats were just locked in another tab. Unlock them here."); }
      const u = await MCrypto.passkeyCreate(account ? account.email : "Ayigora");
      const k = MCrypto.newK(); await saveWrap(u, k); await opened(k, u.cred);
      return true;
    }
    if (kind === "get") {
      const u = await MCrypto.passkeyGet(); await opened(await openWith(u), u.cred);
      return true;
    }
    if (!wraps.length) {                    // locked meanwhile in another tab? then unlock, never a second lock
      await loadWraps();
      if (wraps.length) { intro(); throw new Error("Your chats were just locked in another tab. Unlock them here."); }
    }
    const pass = $("pp-in").value.trim(), setup = !wraps.length;
    if (!pass) throw new Error(setup ? "Your passphrase is empty." : "Type your passphrase first.");
    if (setup && pass.length < 12) throw new Error("Use at least 12 characters.");
    status(setup ? "Locking your chats…" : "Opening your chats…");
    const u = await MCrypto.passphraseUnlock(account.id, pass);
    let k;
    if (setup) { k = MCrypto.newK(); await saveWrap(u, k); } else k = await openWith(u);
    status(""); await opened(k, u.cred);
    $("pp-in").value = "";
    return true;
  } catch (e) {
    idCache = null; me = null; status(""); show("lock");
    if (e.code === "no_prf") { PRF = false; ppMode = true; intro(); $("pk-error").textContent = `This browser can't use ${FACE} for this, so use the six words.`; return false; }
    $("pk-error").textContent = e.name === "NotAllowedError" ? `${cap1(FACE)} wasn't used. Try again, or use a passphrase instead.` : plain(e);
    return false;
  }
}
async function opened(k, cred) {           // the notebook is open: this device remembers its key until sign-out
  idCache = { kind: "account", base: k.userId, key: k.key, cred, tag: await MCrypto.notebookTag(k) };
  await nbFor(); devKey.keep(k); unlocked();
}
// This device remembers the unlocked notebook key until sign-out, so the passphrase is typed once per device. It's
// kept in IndexedDB, encrypted under a key this browser can use but not export.
const devKey = (() => {
  let db = null;
  const open = () => db || (db = new Promise((ok, no) => {
    const r = indexedDB.open("ayigora-key", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("k");
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  }));
  const tx = async (mode, fn) => { const d = await open(); return new Promise((ok, no) => {
    const t = d.transaction("k", mode), q = fn(t.objectStore("k"));
    t.oncomplete = () => ok(q.result); t.onerror = () => no(t.error);
  }); };
  return {
    async keep(k) {
      try {
        const dk = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        const iv = MCrypto.rand(12), pt = new Uint8Array(64);
        pt.set(Uint8Array.from(k.userId.match(/../g), (x) => parseInt(x, 16))); pt.set(k.key, 32);
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, dk, pt));
        await tx("readwrite", (s) => s.put({ dk, iv, ct, account: account.id }, "notebook"));
      } catch (e) { /* not remembered: the passphrase is asked next time */ }
    },
    async get() {
      try {
        const r = await tx("readonly", (s) => s.get("notebook"));
        if (!r || !account || r.account !== account.id) return null;
        const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: r.iv }, r.dk, r.ct));
        return { userId: Attest.hex(pt.slice(0, 32)), key: pt.slice(32) };
      } catch (e) { return null; }
    },
    async drop() { try { await tx("readwrite", (s) => s.delete("notebook")); } catch (e) { /* nothing kept */ } },
  };
})();
// Change passphrase (or add one, where the chats open with Face ID only): never pre-filled, the current passphrase (or
// Face ID) first, and Cancel leaves everything as it was. The same key, locked under the new one; nothing re-encrypted.
let ppViaPasskey = false;
function openPassChange() {
  const pass = wraps.some((w) => w.kind === "passphrase" && w.nb === idCache.tag);
  const pk = wraps.some((w) => w.kind === "passkey" && w.nb === idCache.tag);
  $("pp-sheet-title").textContent = pass ? "Change passphrase" : "Add a passphrase";
  $("pp-user2").value = account ? account.email : ""; $("pp-cur").value = ""; $("pp-new").value = ""; $("pp-msg").textContent = "";
  ppViaPasskey = !pass; show("pp-cur-row", pass); show("pp-cur-pk", pass && pk && PRF); $("pp-cur-pk").textContent = `Use ${FACE} instead`;
  $("pp-save").disabled = false; $("pp-sheet").showModal(); (pass ? $("pp-cur") : $("pp-new")).focus();
}
async function changePassphrase(ev) {
  ev.preventDefault();
  const cur = $("pp-cur").value, pass = $("pp-new").value.trim();
  if (!ppViaPasskey && !cur) { $("pp-msg").textContent = "Type your current passphrase first."; $("pp-cur").focus(); return; }
  if (pass.length < 12) { $("pp-msg").textContent = "Use at least 12 characters for the new one."; $("pp-new").focus(); return; }
  $("pp-save").disabled = true; $("pp-msg").textContent = "";
  try {
    const u = ppViaPasskey ? await MCrypto.passkeyGet() : await MCrypto.passphraseUnlock(account.id, cur);
    const w = (await keysCall({ op: "get", id: u.cred })).wrap;
    let k = null; try { k = w && await MCrypto.unwrapK(u, w); } catch (e) { /* not this one */ }
    if (!k || (await MCrypto.notebookTag(k)) !== idCache.tag)
      throw new Error(ppViaPasskey ? `That ${FACE} doesn't open your chats.` : "That isn't your current passphrase.");
    await saveWrap(await MCrypto.passphraseUnlock(account.id, pass), k);
    $("pp-sheet").close(); renderKeys();
    tell("Passphrase saved. The old one no longer opens your chats.");
  } catch (e) { $("pp-msg").textContent = e.name === "NotAllowedError" ? `${cap1(FACE)} wasn't used. Nothing changed.` : plain(e); }
  $("pp-save").disabled = false;
}
async function addPasskey() {              // Settings: Face ID on this device too, for the chats that are open now
  try {
    const u = await MCrypto.passkeyCreate(account ? account.email : "Ayigora");
    await saveWrap(u, { userId: idCache.base, key: idCache.key }); renderKeys();
    tell(`${cap1(FACE)} added. It opens your chats on this device.`);
  } catch (e) {
    if (e.code === "no_prf") { PRF = false; renderKeys(); tell(`This browser can't use ${FACE} for this.`); return; }
    tell(e.name === "NotAllowedError" ? `${cap1(FACE)} wasn't used. Nothing changed.` : `Not added. ${plain(e)}`);
  }
}
function renderKeys() {                    // Settings: how the chats open (a passphrase, passkeys)
  const ul = $("keys"); ul.innerHTML = "";
  const mine = idCache && idCache.tag ? wraps.filter((w) => w.nb === idCache.tag) : [];
  const pp = mine.find((w) => w.kind === "passphrase"), keys = mine.filter((w) => w.kind === "passkey");
  $("keys-note").textContent = !idCache ? (wraps.length ? "Unlock your chats to change how they open." : "Your chats aren't locked yet: you choose how at your first kept chat.")
    : "Your chats open with:";
  show("pp-change-open", !!idCache); $("pp-change-open").textContent = pp ? "Change passphrase" : "Add a passphrase";
  show("add-passkey", !!idCache && PRF && !keys.some((w) => w.id === idCache.cred));   // not twice on one device $("add-passkey").textContent = `Add ${FACE} on this device`;
  for (const w of [...(pp ? [pp] : []), ...keys]) {
    const li = document.createElement("li"), t = document.createElement("span");
    t.innerHTML = "<b></b><span></span>"; t.firstChild.textContent = w.kind === "passphrase" ? "Your passphrase" : (w.label || "Passkey");
    t.lastChild.textContent = `Added ${new Date(w.created * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}${w.id === idCache.cred ? " · used here" : ""}`;
    li.append(t);
    if (w.kind === "passkey") {
      const rm = document.createElement("button"); rm.className = "link danger"; rm.textContent = "Remove";
      rm.onclick = () => removeKey(w, mine.length); li.append(rm);
    }
    ul.append(li);
  }
}
async function removeKey(w, count) {
  const last = count <= 1;
  await ask({ title: last ? "Remove the only way in?" : `Remove ${w.label || "this passkey"}?`, danger: true, ok: "Remove",
    body: last ? "It's the only way left to open your chats. Without it, they can never be opened again, by you or by us."
               : "It won't open your chats any more. Your other ways in still do.",
    run: async () => { await keysCall({ op: "delete", id: w.id }); await loadWraps(); renderKeys(); tell("Removed."); } });
}
function unlocked() {
  noNb = false; ppMode = false; document.body.classList.remove("locked");
  show("lock", false); show("unlock-side", false); show("locked-note", false); fresh(!channel && !$("intro").hidden);
  loadChats(); saveLeftover(); loadInbox().then(claimShared);
}
async function unlockAndStart(kind) {
  if (!(await unlock(kind))) return;
  if (carrying) { await adopt(); return; }
  if (!channel) start(true);
}
// Back to this tab after unlocking in another: open here too (the key this browser remembers), or show the right card.
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !APP || idCache || !account || carrying) return;
  const k = await devKey.get();
  if (k) { try { await opened(k, null); if (!channel && !noNb) newChat(char.id); } catch (e) { idCache = null; me = null; } return; }
  const had = wraps.length; await loadWraps();
  if (wraps.length !== had && !$("lock").hidden) intro();
});
// The first message of a new chat. It never unlocks or sets a lock by itself: if the card is unanswered, the card
// says so and the message stays in the box.
async function begin() {
  if (!idCache && !noNb) { nudge(); return false; }
  if (carrying) return adopt();
  return start(!noNb);
}

// A guest's chat, carried into the account. Before sign-in it's sealed by the enclave without a notebook and kept in
// this tab (sessionStorage). Going to sign in from it hands the sealed copy to localStorage for an hour, so the tab
// that ends up signed in (this one, after a code; another, after the emailed link) takes it. Once the chats are
// unlocked the enclave opens it and the chat goes on as the account's, sealed with its key (server/enclave.py "adopt").
const CARRY = "ayigora-carry", CARRIED = "ayigora-carried", GUEST_CHAT = "midwife-resume-guest";
let carrying = null, leaving = false;      // carrying: the sealed copy, waiting for the chats to unlock
const ses = (k, v) => {                    // sessionStorage, quietly absent when storage is off
  try { if (v === undefined) return sessionStorage.getItem(k); if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); }
  catch (e) { /* storage off */ }
  return null;
};
function carryOut() { if (GUEST && saved) local(CARRY, JSON.stringify({ blob: saved, at: Date.now() })); }
function takeCarry() {
  let c = null; try { c = JSON.parse(local(CARRY) || "null"); } catch (e) { /* not ours */ }
  local(CARRY, null);
  const here = ses(GUEST_CHAT) === "1" ? ses(SAVED) : null;
  if (here) { forget(); ses(GUEST_CHAT, null); }
  const blob = here || (c && Date.now() - c.at < 3600 * 1000 ? c.blob : null);
  if (!blob || local(CARRIED) === blob.slice(-48)) return null;   // another tab took it already
  local(CARRIED, blob.slice(-48)); return blob;
}
async function carryIn(blob) {             // shows the guest's chat; it's kept once the chats are unlocked
  let cid = null; try { cid = JSON.parse(blob).character; } catch (e) { /* the enclave checks it */ }
  pickChar(CHARS.some((c) => c.id === cid) ? cid : char.id); local(LAST_CHAR, char.id);
  chatView(); renderChats(); carrying = blob;
  const wait = addLine("…", "socrates thinking");
  try {                                    // its log, from the sealed copy (no model is called)
    const res = await (await MCrypto.openChannel(enclaveKey, C.apiBase, null)).send({ type: "resume", blob });
    wait.remove(); mood(null); if (res.character) pickChar(res.character);
    for (const [who, text] of res.log || []) { if (who === "me") addLine(text, "me"); else settle(addLine("", "socrates"), text); }
  } catch (e) {
    wait.remove(); mood(null); carrying = null;
    notice("Your chat from before you signed in couldn't be brought over (after a day, it can't be)."); newChat(char.id); return;
  }
  if (idCache) { await adopt(); return; }
  intro(); fresh(false); toBottom(true);
}
async function adopt() {
  const blob = carrying; carrying = null;
  try {
    if (!me) await nbFor();
    const ch = await MCrypto.openChannel(enclaveKey, C.apiBase, me.userId);
    let msg = { type: "adopt", blob, character: char.id, user_key: MCrypto.b64(me.key), create: me.create,
                share_diary: $("exp-share").checked, history: histMode, today: new Date().toLocaleDateString("en-CA") };
    msg = await withIndex(msg, me.userId);
    let res;
    try { res = await ch.send(msg); }
    catch (e) { if (e.code !== "exists") throw e; me.create = false; msg.create = false; res = await ch.send(msg); }
    await histKeep(res);
    channel = ch; memoryChat = true; unsaved = true; keptHere = false; keep(res); ready(res); chatId = res.chat || null;
    show("intro", false); fresh(false);
    if (!$("log").querySelector("li.me")) for (const [who, text] of res.log || []) { if (who === "me") addLine(text, "me"); else settle(addLine("", "socrates"), text); }
    touchChat(); notice("This chat is kept now. Only you can open it.");
    if (!res.closed) { $("input").disabled = false; $("send").disabled = false; $("input").focus(); }
    return true;
  } catch (e) {
    notice(`Your chat from before you signed in couldn't be kept. ${plain(e)}`);
    if (e.code === "cap" || e.code === "paywall") paywalled();
    return false;
  }
}

async function loadChats() {
  const all = [];
  for (const c of CHARS) {
    try {
      const uid = await uidFor(c.id);
      if (histMode === "device" && !(await idb.get(uid + "/index"))) continue;
      const r = await oneOff(uid, await withIndex({ type: "history_list", character: c.id, user_key: b64key() }, uid));
      all.push(...r.chats.map((x) => ({ ...x, character: c.id })));
    } catch (e) { status(`Couldn't open your chats. ${plain(e)}`); }
  }
  const open = chatId && !all.some((x) => x.id === chatId) && chats.find((x) => x.id === chatId);   // listed meanwhile
  if (open) all.push(open);
  chats = all.sort((a, b) => (b.updated || 0) - (a.updated || 0)); renderChats();
}
function renderChats() {
  const nav = $("chats"); nav.innerHTML = "";
  const day = (t) => { const d = new Date(t * 1000); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const today = day(Date.now() / 1000), groups = [];
  for (const e of chats) {
    const ago = Math.round((today - day(e.updated || 0)) / 864e5);
    const label = ago <= 0 ? "Today" : ago === 1 ? "Yesterday" : ago < 7 ? "Previous 7 days"
      : new Date(e.updated * 1000).toLocaleDateString(undefined, { month: "long", year: "numeric" });
    if (!groups.length || groups[groups.length - 1] !== label) { groups.push(label); const h = document.createElement("h3"); h.textContent = label; nav.append(h); }
    const row = document.createElement("div"), b = document.createElement("button"), more = document.createElement("button");
    row.className = "chat-row" + (e.id === chatId ? " on" : "");
    b.className = "chat-item"; b.dataset.char = e.character; b.textContent = e.title || "Untitled";
    b.title = `${(CHARS.find((c) => c.id === e.character) || { name: e.character }).name} · ${e.title || ""}`;
    b.onclick = () => openChat(e);
    more.className = "chat-more"; more.textContent = "⋯"; more.setAttribute("aria-label", "Rename or delete");
    more.onclick = (ev) => { ev.stopPropagation(); chatMenu(row, e); };
    row.append(b, more); nav.append(row);
  }
}
function chatMenu(row, e) {                // Rename, Delete: a small menu under the item
  const open = row.querySelector(".chat-menu");
  document.querySelectorAll(".chat-menu").forEach((m) => m.remove());
  if (open) return;
  const m = document.createElement("div"); m.className = "chat-menu";
  for (const [label, fn] of [["Rename", renameChat], ["Delete", deleteChat]]) {
    const b = document.createElement("button"); b.textContent = label; b.className = label === "Delete" ? "danger" : "";
    b.onclick = (ev) => { ev.stopPropagation(); m.remove(); fn(e); }; m.append(b);
  }
  row.append(m);
}
async function histEdit(e, msg) {          // a renamed or deleted chat: a new index, with us or here
  const uid = await uidFor(e.character);
  const r = await oneOff(uid, await withIndex({ ...msg, character: e.character, user_key: b64key(), chat: e.id }, uid));
  if (histMode === "device") {
    await idb.put(uid + "/index", r.index);
    if (msg.type === "history_delete") await idb.drop(`${uid}/${e.id}`);
  }
}
async function renameChat(e) {
  await ask({ title: "Rename this chat", ok: "Rename", input: { label: "Name", value: e.title || "", max: 80 },
    run: async (t) => {
      if (t === e.title) return;
      await histEdit(e, { type: "history_rename", title: t.slice(0, 80) }); e.title = t.slice(0, 80); e.named = true; renderChats();
    } });
}
async function deleteChat(e) {
  await ask({ title: "Delete this chat?", body: `“${e.title || "Untitled"}” is erased here and from our storage, with every backup.`,
    ok: "Delete", danger: true,
    run: async () => {
      if (e.id === chatId) await newChat();  // this dialogue stops first, so nothing writes it back
      await histEdit(e, { type: "history_delete" });
      chats = chats.filter((c) => c !== e); renderChats(); tell("Deleted.");
    } });
}
function shortTitle(text) {                // as the enclave titles a chat (server/enclave.py _title)
  const line = text.trim().split("\n")[0].replace(/[*#_`]+/g, "").trim();
  return line.length <= 60 ? line : line.slice(0, 57).replace(/\s+\S*$/, "") + "…";
}
function touchChat(title) {                // the open chat's entry, after an exchange, without asking again
  if (!histOn() || !chatId) return;
  let e = chats.find((c) => c.id === chatId);
  if (!e) {
    const first = $("log").querySelector("li.me"); if (!first) return;
    e = { id: chatId, character: char.id, title: shortTitle(first.textContent) }; chats.push(e);
  }
  e.updated = Date.now() / 1000; if (title && !e.named) e.title = shortTitle(title);
  chats.sort((a, b) => (b.updated || 0) - (a.updated || 0)); renderChats();
}
async function openChat(e) {               // a past chat, continued: a new dialogue in the enclave, from its sealed record
  closeDrawer();
  if (e.id === chatId && channel) return;
  if (!idCache) { tell("Unlock your chats first."); return; }
  pickChar(e.character); local(LAST_CHAR, char.id);
  chatView(); renderChats(); await nbFor();
  memoryChat = true; unsaved = false; keptHere = false;
  const wait = addLine("…", "socrates thinking");
  try {
    channel = await MCrypto.openChannel(enclaveKey, C.apiBase, me.userId);
    const msg = { type: "start", character: char.id, memory: true, user_key: MCrypto.b64(me.key), create: me.create,
                  history: histMode, continue: e.id, today: new Date().toLocaleDateString("en-CA") };
    if (histMode === "device") msg.chat_blob = (await idb.get(`${me.userId}/${e.id}`)) || "";
    else msg._host = { history_chat: e.id };
    if (TEST) msg.test = true;
    const res = await channel.send(msg);
    wait.remove(); mood(null); keep(res); ready(res); chatId = res.chat; renderChats();
    curFrom = fromChats[chatId] || null; if (curFrom) fromCard(curFrom);
    outPieces = {};                        // its drafts, as its sealed record kept them
    for (const [k, p] of Object.entries(res.pieces || {})) {
      outPieces[k] = { text: p.text, final: p.final };
      if (p.published) Object.assign(outPieces[k], { published: true, id: p.published.id, token: p.published.token, url: pieceUrl(p.published.id) });
    }
    for (const [who, text] of res.log) { if (who === "me") addLine(text, "me"); else settle(addLine("", "socrates"), text); }
    toBottom(true); $("input").focus();
  } catch (err) { failed(wait, "Couldn't open this chat.", err); channel = null; if (err.code === "paywall") paywalled(); }
}

// Settings: the account, how the chats open, memory, chats, privacy, and deleting.
function openSettings() {
  closeDrawer(); show("proof", false); show("pricing", false);
  const nb = !!(me && !me.create);
  show("nb-tools", !!idCache); show("exp-view", nb); show("exp-entries", false);
  $("set-nb-note").textContent = !idCache ? (wraps.length ? "Unlock your chats to see what Midwife remembers." : "Nothing yet: it starts with your first kept chat.").replace("Midwife", NAME)
    : nb ? "" : `Nothing yet: ${NAME} remembers once a chat ends.`;
  document.querySelectorAll('input[name="hist-mode"]').forEach((r) => { r.disabled = !idCache; });
  show("hist-export", !!(account && account.export && idCache && chats.length));
  show("delete-everything", !!idCache); renderKeys(); accountLine();
  show("settings"); scrollTo({ top: 0, behavior: "smooth" });
}
async function setHistoryMode(ev) {
  const mode = ev.target.value, was = histMode;
  const back = () => { document.querySelector(`input[name="hist-mode"][value="${histMode}"]`).checked = true; };
  const r = await ask({ title: mode === "device" ? "Keep chats only on this device?" : "Keep your chats with you, sealed?", ok: "Change",
    body: mode === "device" ? "We delete every chat we hold for you, including past ones: they aren't moved here. From now on, chats stay in this browser only."
                            : "Chats kept only on this device stay there and won't show in your list.",
    run: async () => {
      histMode = mode;
      try {
        for (const c of CHARS) {   // every character's memory keeps the setting (sealed); the host's copies go when it's "device"
          const uid = await uidFor(c.id);
          await oneOff(uid, { type: "experience_settings", character: c.id, user_key: b64key(), history: mode, _host: { history: true } });
        }
      } catch (e) { histMode = was; throw e; }
      local(HIST_MODE, mode); loadChats();
      tell(mode === "device" ? "Saved. Your chats now stay only on this device; we keep none." : "Saved. We keep your chats, sealed.");
    } });
  back(); if (!r) return;
}
async function dropNotebook(cid) {        // a character's memory and its chats: with us (every version) and here
  const uid = await uidFor(cid);
  try { await oneOff(uid, await withIndex({ type: "experience_delete_all", character: cid, user_key: b64key() }, uid)); }
  catch (e) { if (e.code !== "no_notebook") throw e; }
  await idb.drop(uid + "/");
  let u = null; try { u = JSON.parse(local(UNSAVED) || "null"); } catch (e) { /* not ours */ }
  if (u && u.userId === uid) { local(UNSAVED, null); show("unsaved", false); }
  chats = chats.filter((x) => x.character !== cid);
}
async function deleteNotebook(cid) {
  const name = (CHARS.find((c) => c.id === cid) || { name: NAME }).name;
  await ask({ title: `Delete your chats with ${name}?`, danger: true, ok: "Delete",
    body: `Every chat with ${name} and everything ${name} remembers, with every backup. This can't be undone.`,
    run: async () => { await dropNotebook(cid); me = null; show("settings", false); newChat(cid); tell("Deleted."); } });
}
async function deleteEverything() {
  await ask({ title: "Delete all chats and memory?", danger: true, ok: "Delete all",
    body: "Every chat, and everything remembered about you, with every backup. Your account stays. This can't be undone.",
    run: async () => {
      for (const c of CHARS) await dropNotebook(c.id);
      me = null; show("settings", false); newChat(); tell("Everything is deleted.");
    } });
}
// Delete the account, with or without the passphrase: the host erases what it can attribute to it (the sealed
// records it opened, its chat history, its keys), cancels a subscription with Dodo, then the account. A paid account
// isn't deleted while its subscription can't be cancelled (the sheet says so).
async function deleteAccount() {
  const paid = account && account.subscribed && account.plan !== "free" && account.plan !== "unlimited";
  await ask({ title: "Delete your account?", danger: true, ok: "Delete my account",
    body: ["Your account, every chat and everything remembered about you are erased, with every backup within 35 days. This can't be undone.",
           paid ? `Your ${PLAN_NAME[account.plan]} subscription is cancelled now.` : ""],
    input: { label: "Type DELETE to confirm", match: "DELETE", type: "text" },
    run: async () => {
      if (idCache) for (const c of CHARS) { try { await dropNotebook(c.id); } catch (e) { /* the host erases it next */ } }
      const r = await accountCall("/api/account-delete");   // a 409: the subscription couldn't be cancelled; nothing deleted
      await devKey.drop(); try { await idb.drop(""); } catch (e) { /* nothing here */ }
      signedOut();
      return { title: "Your account is deleted", body: [
        r.cancelled ? "Your subscription is cancelled: you won't be charged again." : "",
        "Everything we held for you is erased. Thank you for the conversations."], done: () => location.reload() };
    } });
}
// Forgot the passphrase (or lost the only passkey): the old chats can't be opened by anyone, us included. Starting
// fresh drops the ways in and the records the account opened, and starts an empty set of chats; the account stays.
async function startFresh() {
  await ask({ title: "Start fresh?", danger: true, ok: "Start fresh",
    body: ["Without your passphrase, your old chats and what Midwife remembers can't be opened, by you or by us. Starting fresh erases them and starts again, empty. Your account and plan stay.".replace("Midwife", NAME)],
    run: async () => {
      await accountCall("/api/start-fresh");
      await devKey.drop(); try { await idb.drop(""); } catch (e) { /* nothing here */ }
      wraps = []; idCache = null; me = null; chats = []; ownPass = false; ppMode = false;
      $("pp-in").value = ""; newChat(char.id);
      return { title: "Started fresh", body: "Choose how to lock your new chats, and carry on." };
    } });
}
async function exportText() {             // switched on by support, once, for a data request: every chat, as text
  const out = [];
  try {
    for (const c of CHARS) {
      const ids = chats.filter((x) => x.character === c.id).map((x) => x.id), uid = await uidFor(c.id);
      for (let i = 0; i < ids.length; i += 50) {
        const part = ids.slice(i, i + 50), msg = { type: "history_get", character: c.id, user_key: b64key(), chats: part };
        if (histMode === "device") msg.blobs = Object.fromEntries(await Promise.all(part.map(async (x) => [x, (await idb.get(`${uid}/${x}`)) || ""])));
        else msg._host = { history_chats: part };
        for (const x of (await oneOff(uid, msg)).chats)
          out.push(`${x.title || "Untitled"} · ${x.date || "Undated"} · ${c.name}\n\n` + x.log.map(([w, t]) => `${w === "me" ? "Me" : c.name}: ${t}`).join("\n\n"));
      }
    }
    download("ayigora-chats.txt", out.join("\n\n---\n\n"), "text/plain");
    try { await accountCall("/api/export-done"); } catch (e) { /* the switch stays on; harmless */ }
    account.export = false; show("hist-export", false);
  } catch (e) { tell(`Couldn't download. ${plain(e)}`); }
}

// The sidebar is a drawer on a phone.
function closeDrawer() { document.body.classList.remove("drawer"); show("scrim", false); }
function openDrawer() { document.body.classList.add("drawer"); show("scrim"); }

// Share: always as a link to a page (read.html), never pasted text. Three kinds: the dialogue (kind "argued": the
// person's turns tidied, nothing added, details kept), and an essay or a short story (abstract, with personal details
// removed: that's why they exist). Pieces of the old literal kind "dialogue" still render. The story is hidden for
// now (its trials read as one template): stories already published still render. A story or
// essay is drafted, examined and rebuilt, then the person may give their opinion once (final). Nothing is public until
// they press Publish; what's published is exactly what they see. The token to take it down stays in this browser.
const OUT_NOTES = {
  argued: () => `Your conversation with ${NAME}. Your turns tidied, typos fixed, nothing added; ${NAME}'s stay word for word. Names and details stay too: check it before you publish.`,
  story: () => "A short story from your thinking and where you landed, in a writer's words. Details removed. Takes a minute or two.",
  essay: () => "A reflection making your argument: your claims, what they assume, where you landed. Details removed. Takes a minute or two.",
};
const PIECE_MIN = 10;                      // the person's messages before a reflection (server/enclave.py PIECE_MIN)
const myTurns = () => document.querySelectorAll("#log li.me").length;
const STAGES = { drafting: "Finding the spine, drafting…", reviewing: "Questioning the draft…", rebuilding: "Rebuilding it…" };
let outPieces = {};
// The dialogue of this chat, if it was published from this browser: an essay may link to it (the person's choice).
function dialogueOfChat() {
  const d = outPieces.argued;
  if (d && d.published) return { id: d.id, token: d.token };
  try {
    const mine = JSON.parse(localStorage.getItem("ayigora-published") || "{}");
    const hit = chatId && Object.entries(mine).find(([, v]) => v.kind === "argued" && v.chat === chatId);
    return hit ? { id: hit[0], token: hit[1].token } : null;
  } catch (e) { return null; }
}
const pieceUrl = (id) => C.readBase ? `${C.readBase}${id}` : new URL(`read#${id}`, location.href).href;   // readBase: a page per piece, for link previews
function outKindNow() { return document.querySelector('input[name="out-kind"]:checked').value; }
function outShow() {
  const kind = outKindNow(), p = outPieces[kind], short = kind !== "argued" && !p && myTurns() < PIECE_MIN;
  $("out-note").textContent = short ? `A reflection needs ${PIECE_MIN} of your messages (you have ${myTurns()}).` : OUT_NOTES[kind]();
  show("out-go", !p); $("out-go").disabled = short;
  $("out-go").textContent = kind === "story" || kind === "essay" ? "Write it" : "Prepare it";
  show("out-piece", !!p); show("out-more", !!p && !p.final && !p.published);
  show("out-pub", !!p && !p.published); show("out-where", !!p && !p.published && kind !== "argued");  // a dialogue keeps names: link only
  show("out-own", !!p);
  show("out-dlink", !!p && !p.published && kind !== "argued" && !!dialogueOfChat()); show("out-link", !!(p && p.published));
  if (p) drawPiece($("out-piece"), p.text, kind, NAME);
  if (p && p.published) $("out-url").value = p.url;
}
// Busy: what's happening is said in the button that started it; afterwards, a result or an error below.
let outBtn = null;
function outBusy(on, text = "") {
  ["out-go", "out-rewrite", "out-pub"].forEach((id) => { $(id).disabled = on; });
  document.querySelectorAll('input[name="out-kind"]').forEach((r) => { r.disabled = on; });
  if (outBtn) { outBtn.textContent = outBtn.dataset.label; outBtn.classList.remove("busy"); outBtn = null; }
  if (on) {
    outBtn = ["out-go", "out-pub", "out-rewrite"].map($).find((b) => b.offsetParent !== null) || null;
    if (outBtn) { outBtn.dataset.label = outBtn.textContent; outBtn.classList.add("busy"); }
    outSay(text); $("out-status").textContent = "";
  } else $("out-status").textContent = text;
}
function outSay(text) { if (outBtn) outBtn.textContent = text; else $("out-status").textContent = text; }
async function outWrite() {
  const kind = outKindNow();
  outBusy(true, kind === "story" || kind === "essay" ? "Starting…" : "Preparing…");
  try {
    const r = await talk({ type: "piece", kind }, undefined, (rec) => { if (STAGES[rec.stage]) outSay(STAGES[rec.stage]); });
    if (!r.piece) throw new Error(r.error || "nothing came back");
    outPieces[kind] = { text: r.piece, final: r.final === true }; outBusy(false);
  } catch (e) { outBusy(false, `Couldn't write it. ${plain(e)}`); }
  outShow();
}
async function outRewrite() {
  const kind = outKindNow(), text = $("out-opinion").value.trim();
  if (!text) { $("out-opinion").focus(); return; }
  outBusy(true, "Rewriting with your opinion…");
  try {
    const r = await talk({ type: "piece_opinion", kind, text });
    if (!r.piece) throw new Error(r.error || "nothing came back");
    outPieces[kind] = { text: r.piece, final: true }; $("out-opinion").value = ""; outBusy(false, "Final. Publish it if it's yours.");
  } catch (e) { outBusy(false, `Couldn't rewrite it. ${plain(e)}`); }
  outShow();
}
async function outPublish() {
  const kind = outKindNow();
  outBusy(true, "Publishing…");
  try {
    const r = await talk({ type: "piece_publish", kind });
    if (!r.published) throw new Error(r.error || "nothing came back");
    const { id, token } = r.published;
    const url = pieceUrl(id);
    Object.assign(outPieces[kind], { published: true, url, id, token });
    try {
      const mine = JSON.parse(localStorage.getItem("ayigora-published") || "{}");
      mine[id] = { token, kind, chat: chatId || null, at: Date.now() }; localStorage.setItem("ayigora-published", JSON.stringify(mine));
    } catch (e) { /* the link still works; only taking it down later from this browser won't */ }
    const listed = kind !== "argued" && document.querySelector('input[name="out-where"]:checked').value === "listed", pen = $("out-pen").value.trim();
    const dlg = kind !== "argued" && $("out-dlink-on").checked ? dialogueOfChat() : null;
    if (listed) local(PEN, pen);
    const parent = chatId ? fromChats[chatId] : curFrom;
    let said = listed ? `Published, and listed in Discover as ${pen || "Anonymous"}.` : "Published.";
    if (listed || parent || dlg) {         // its place in the tree: listed or not, the piece it was built on, its dialogue
      try {
        const m = await fetch(`${C.apiBase}/api/piece-meta`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, token, listed, pen, parent: parent ? parent.id : null,
                                 dialogue: dlg ? dlg.id : null, dialogue_token: dlg ? dlg.token : null }) });
        if (!m.ok) throw new Error(m.status);
      } catch (e) { said = "Published, but not listed yet: open the link and list it from there."; }
    }
    outBusy(false, said);
  } catch (e) { outBusy(false, `Couldn't publish. ${plain(e)}`); }
  outShow();
}
async function outShareLink() {
  const p = outPieces[outKindNow()];
  try {
    if (navigator.share) { await navigator.share({ url: p.url }); return; }
    await navigator.clipboard.writeText(p.url); $("out-status").textContent = "Link copied.";
  } catch (e) { if (e.name !== "AbortError") { $("out-url").select(); $("out-status").textContent = "Copy the link above."; } }
}
async function outTakeDown() {
  const kind = outKindNow(), p = outPieces[kind];
  $("out").close();
  const sure = await ask({ title: "Take this down?", body: "The link stops working for everyone. This can't be undone.", ok: "Take it down", danger: true });
  $("out").showModal(); if (!sure) return;
  outBusy(true, "Taking it down…");
  try {
    const r = await fetch(`${C.apiBase}/api/piece-delete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: p.id, token: p.token }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    try { const mine = JSON.parse(localStorage.getItem("ayigora-published") || "{}"); delete mine[p.id]; localStorage.setItem("ayigora-published", JSON.stringify(mine)); } catch (e) { /* ignore */ }
    delete outPieces[kind]; outBusy(false, "Taken down.");
  } catch (e) { outBusy(false, `Couldn't take it down. ${plain(e)}`); }
  outShow();
}
// Once a chat, when a reflection becomes possible: a quiet note that opens Share on the Reflection tab.
function reflectionReady() {
  if ($("log").querySelector(".refl-note")) return;
  notice("You can turn this into a reflection now: a short piece written from your conversation, to keep or publish.");
  const li = $("log").lastElementChild; li.classList.add("refl-note");
  const b = Object.assign(document.createElement("button"), { className: "link", type: "button", textContent: "Write a reflection" });
  b.onclick = () => { openShare(); document.querySelector('input[name="out-kind"][value="essay"]').checked = true; outShow(); };
  li.append(" ", b);
}
function openShare() {                    // drafts stay with the chat (and in its sealed record): reopening shows them
  document.querySelector('input[name="out-kind"][value="argued"]').checked = true; $("out-dlink-on").checked = false;
  outBusy(false); show("out-priv", false); outShow(); $("out").showModal();
}
document.querySelectorAll('input[name="out-kind"]').forEach((r) => { r.onchange = () => { $("out-status").textContent = ""; show("out-priv", false); outShow(); }; });
document.querySelectorAll('input[name="out-where"]').forEach((r) => { r.onchange = () => {
  const on = document.querySelector('input[name="out-where"]:checked').value === "listed";
  show("out-pen", on); if (on) { $("out-pen").value = $("out-pen").value || local(PEN) || ""; $("out-pen").focus(); }
}; });
$("share-out").onclick = openShare; $("share-end").onclick = openShare;
$("out-go").onclick = outWrite; $("out-rewrite").onclick = outRewrite; $("out-pub").onclick = outPublish;
$("out-share").onclick = outShareLink; $("out-down").onclick = outTakeDown; $("out-cancel").onclick = () => $("out").close();

// Test mode: the enclave shows the exact text it would send (the conversation as the person saw it); only after they
// confirm does it release that text, once, to the operator. Off unless the page was opened with ?test=1.
async function shareConversation() {
  $("share-send").disabled = true; $("share-status").textContent = "";
  try {
    const r = await talk({ type: "share_preview" });
    if (r.error) throw new Error(r.error);
    $("share-text").textContent = r.text; $("share-send").disabled = false; $("share").showModal();
  } catch (e) { status(`Couldn't prepare it. ${plain(e)}`); }
}
async function shareConfirmed() {
  $("share-send").disabled = true;
  try { await channel.send({ type: "share" }); $("share").close(); status("Sent to the builder. Thank you."); }
  catch (e) { $("share-status").textContent = `Not sent. ${plain(e)}`; $("share-send").disabled = false; }
}

function download(name, text, type = "text/markdown") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- wiring
$("retry").onclick = () => location.reload();
$("badge").onclick = () => { const on = $("proof").hidden; show("proof", on); if (on) { show("pricing", false); show("settings", false); scrollTo({ top: 0, behavior: "smooth" }); } };
document.querySelectorAll("[data-close]").forEach((b) => { b.onclick = () => {
  show(b.dataset.close, false);
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
}; });
// The arrangement (price, privacy, terms, billing) is one panel of this page: #pricing opens it, and #privacy, #terms
// and #billing open it at that part.
const PARTS = ["privacy", "terms", "billing"];
function openPage() {
  const id = location.hash.slice(1);
  if (id !== "pricing" && !PARTS.includes(id)) return;
  show("proof", false); show("settings", false); show("pricing");
  PARTS.forEach((p) => { $(p).open = p === id; });
  $(id).scrollIntoView({ behavior: "smooth", block: "start" });
}
$("insight-close").onclick = () => $("insight-sheet").close();
$("insight-sheet").addEventListener("click", (e) => { if (e.target === $("insight-sheet")) $("insight-sheet").close(); });   // a tap above the sheet
$("choose").onclick = toSetup;
document.querySelectorAll(".more .menu button").forEach((b) => b.addEventListener("click", () => { b.closest("details").open = false; }));
addEventListener("hashchange", openPage);
openPage();
document.querySelectorAll("[data-open]").forEach((a) => { a.onclick = (e) => { e.preventDefault(); show("pricing", false); show("settings", false); show(a.dataset.open); scrollTo({ top: 0, behavior: "smooth" }); }; });
$("no-memory").onclick = () => start(false);
$("exp-go").onclick = expGo;
$("exp-create-instead").onclick = () => { me = unfound; unfound = null; $("exp-error").textContent = ""; notebookReady(); };
$("exp-view").onclick = viewExperience;
$("exp-share").onchange = setShare;
$("exp-delete-all").onclick = deleteAll;
$("pk-new").onclick = () => unlockAndStart("new");
$("pk-go").onclick = () => unlockAndStart("get");
$("pp-form").onsubmit = (e) => { e.preventDefault(); unlockAndStart("pass"); };
$("pp-own").onclick = () => { ownPass = true; $("pp-in").value = ""; intro(); $("pp-in").focus(); };
$("pp-copy").onclick = async () => {
  try { await navigator.clipboard.writeText($("pp-in").value); $("pp-copy").textContent = "Copied"; setTimeout(() => { $("pp-copy").textContent = "Copy"; }, 2000); }
  catch (e) { $("pp-in").select(); }
};
$("pp-alt").onclick = () => { ppMode = !ppMode; intro(); };
$("pp-forgot").onclick = startFresh;
$("pp-change-open").onclick = openPassChange;
$("pp-change").onsubmit = changePassphrase;
$("pp-cancel").onclick = () => $("pp-sheet").close();
$("pp-suggest").onclick = () => { $("pp-new").value = suggestPass(); $("pp-new").select(); };
$("pp-cur-pk").onclick = () => { ppViaPasskey = true; show("pp-cur-row", false); show("pp-cur-pk", false); $("pp-new").focus(); };
$("add-passkey").onclick = addPasskey;
$("unlock-side").onclick = () => { noNb = false; closeDrawer(); if (!channel || !memoryChat) newChat(char.id); };
$("no-nb").onclick = () => {
  const was = carrying; carrying = null; noNb = true; show("lock", false); document.body.classList.remove("locked");
  if (was) { $("intro-q").after($("lock")); notice(`This chat won't be kept. To keep your next ones, tap "Keep your chats" in the menu.`); start(false); return; }
  start(false); notice(`This chat won't be kept, and ${NAME} won't remember it. To keep your chats, tap "${wraps.length ? "Unlock" : "Keep"} your chats" in the menu.`);
};
$("up-plans").onclick = () => { show("settings", false); show("pricing"); scrollTo({ top: 0, behavior: "smooth" }); };
$("up-max").onclick = () => moveToMax();
$("delete-everything").onclick = deleteEverything;
$("delete-account").onclick = deleteAccount;
document.addEventListener("click", () => document.querySelectorAll(".chat-menu").forEach((m) => m.remove()));
$("pk-older").onclick = () => show("exp-form", $("exp-form").hidden);
document.querySelectorAll('input[name="hist-mode"]').forEach((r) => { r.onchange = setHistoryMode; });
$("hist-export").onclick = exportText;
$("new-chat").onclick = () => newChat();
$("pick").onchange = () => newChat($("pick").value);
$("open-settings").onclick = openSettings;
$("menu").onclick = openDrawer;
$("scrim").onclick = closeDrawer;
$("start").onclick = () => start(true);
$("say").onsubmit = say;
$("input").onkeydown = (e) => {                 // Enter sends (Shift+Enter: a new line); on a phone, Return is a new line
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !TOUCH) { e.preventDefault(); $("say").requestSubmit(); }
};
// The chat leaves room under the last message for the dock, whatever its height (dictation, wrapped links, keyboard).
if (window.ResizeObserver) new ResizeObserver(() => {
  document.documentElement.style.setProperty("--dock-h", document.querySelector(".dock").offsetHeight + "px");
}).observe(document.querySelector(".dock"));
function grow() { const t = $("input"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.4) + "px"; }
$("input").oninput = () => { grow(); if ($("input").value.trim()) show("starters", false); };
// The keyboard opening shrinks the screen: keep the latest message in view (unless they scrolled up to read).
if (window.visualViewport) visualViewport.addEventListener("resize", () => { if (stick) toBottom(); });
buildChooser();
for (const c of SHOWN) { const o = document.createElement("option"); o.value = c.id; o.textContent = c.name; $("pick").append(o); }
pickChar(char.id);
document.body.classList.toggle("multi", SHOWN.length > 1);      // the character menu, when there's a choice
if (TEST) { show("test-banner"); show("share-open"); show("test-note"); }
$("share-open").onclick = () => { $("out").close(); shareConversation(); };
$("share-send").onclick = shareConfirmed;
$("share-cancel").onclick = () => $("share").close();
// Start on touch-down, not on release: people start talking the moment their finger lands. Keyboard users get click.
$("mic").onpointerdown = (e) => { e.preventDefault(); dictate(); };
$("mic").onclick = (e) => { if (e.detail === 0) dictate(); };
// Fetch the voice token ahead of time, so pressing the mic doesn't wait for it.
const warmVoice = () => { if (voiceOn && channel) voiceToken().catch(() => {}); };
$("mic").addEventListener("pointerdown", warmVoice); $("input").addEventListener("focus", warmVoice);
$("end").onclick = end;
$("talk").onclick = () => (talkOn ? stopTalk() : startTalk());
$("call-end").onclick = () => stopTalk();
const talkBtn = $("call-talk");                      // hold to talk; a quick tap locks the microphone, a second tap sends
talkBtn.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  if (rec && rec.locked) { pressEnd(); return; }
  downAt = Date.now(); pressStart();
});
talkBtn.addEventListener("pointerup", () => {
  if (!rec || rec.locked) return;
  if (Date.now() - downAt < TAP_MS) { rec.locked = true; talkState("locked"); return; }
  pressEnd();
});
talkBtn.addEventListener("pointercancel", () => { if (rec && !rec.locked) pressEnd(); });
talkBtn.addEventListener("contextmenu", (e) => e.preventDefault());
// On a keyboard, Space works like the circle: hold to talk, a quick tap locks, a second tap sends. Not while typing.
const spaceTalks = (e) => e.code === "Space" && talkOn && !e.target.closest("textarea, input, [contenteditable]")
  && (!$("call").classList.contains("mini") || document.activeElement !== $("input"));
document.addEventListener("keydown", (e) => {
  if (!spaceTalks(e)) return;
  e.preventDefault();
  if (e.repeat) return;
  if (rec && rec.locked) { pressEnd(); return; }
  downAt = Date.now(); pressStart();
});
document.addEventListener("keyup", (e) => {
  if (!spaceTalks(e)) return;
  e.preventDefault();
  if (!rec || rec.locked) return;
  if (Date.now() - downAt < TAP_MS) { rec.locked = true; talkState("locked"); return; }
  pressEnd();
});
$("call-chat").onclick = () => miniCall(!$("call").classList.contains("mini"));
$("newmsg").onclick = () => toBottom(true);
// Saves the piece shown in Share (not the conversation) as a PDF, the same way: drawn on its own, printed, removed.
function piecePdf() {
  const kind = outKindNow(), p = outPieces[kind];
  if (p) printPiece(p.text, kind, NAME, "out");
}
function printPiece(text, kind, name, dialog) {
  const box = $("print-piece"); drawPiece(box, text, kind, name);
  const h = box.querySelector("h1"), t = document.title;
  document.title = (h ? h.textContent : `Ayigora ${kind === "essay" ? "reflection" : "dialogue"}`).slice(0, 80);
  document.body.classList.add("print-piece"); $(dialog).close();
  const done = () => { document.body.classList.remove("print-piece"); box.replaceChildren(); document.title = t; window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done); window.print();   // afterprint cleans up (print may not block, on phones)
}
$("out-pdf").onclick = piecePdf;

// A piece for one person. Sealed here under a fresh key that travels only in the link's fragment (never sent to us);
// the relay keeps the sealed copy until the first signed-in person claims it. Their browser re-seals it under their
// notebook key, keeps that in their inbox, and the shared copy is erased. The sender sees who claimed it.
const SHARE_INFO = "ayigora-share-v1", INBOX_INFO = "ayigora-inbox-v1", PRIVATE = "ayigora-private", PENDING = "ayigora-share-pending";
const b64u = (b) => MCrypto.b64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s) => MCrypto.unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
const jget = (k) => { try { return JSON.parse(localStorage.getItem(k) || "{}"); } catch (e) { return {}; } };
const jset = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* this browser won't remember */ } };
const privOf = (kind) => Object.entries(jget(PRIVATE)).find(([, v]) => v.kind === kind && v.chat === (chatId || null) && v.text === outPieces[kind].text);
async function outPrivate() {
  const kind = outKindNow(), p = outPieces[kind];
  if (!p) return;
  let hit = privOf(kind);
  if (!hit) {
    $("out-private").disabled = true; $("out-status").textContent = "Sealing it…";
    try {
      const raw = MCrypto.rand(32);
      const sealed = await MCrypto.seal(raw, SHARE_INFO, { v: 1, kind, text: p.text, name: NAME, at: Date.now() });
      const r = await fetch(`${C.apiBase}/api/private-put`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sealed }) });
      const out = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(out.error || r.status);
      const mine = jget(PRIVATE);
      mine[out.id] = { token: out.token, kind, chat: chatId || null, text: p.text, url: `${location.origin}${location.pathname}#s=${out.id}.${b64u(raw)}`, at: Date.now() };
      jset(PRIVATE, mine); hit = [out.id, mine[out.id]]; $("out-status").textContent = "";
    } catch (e) { $("out-status").textContent = `Couldn't make the link. ${plain(e)}`; $("out-private").disabled = false; return; }
    $("out-private").disabled = false;
  }
  const [id, v] = hit;
  $("out-priv-url").value = v.url; show("out-priv");
  $("out-priv-note").textContent = "Checking…";
  try {
    const r = await fetch(`${C.apiBase}/api/private-status`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, token: v.token }) });
    const st = await r.json();
    if (!r.ok) throw new Error(st.error || r.status);
    $("out-priv-note").textContent = st.claimed
      ? `Opened by ${st.claimed.email} on ${new Date(st.claimed.at * 1000).toLocaleDateString()}. The link no longer works.`
      : "Only the first person who opens it, signed in, can read it; then the link stops working, and you'll see who it was here. We can't read it: the key is in the link.";
  } catch (e) { $("out-priv-note").textContent = `Couldn't check it. ${plain(e)}`; }
}
async function outPrivShare() {
  const url = $("out-priv-url").value;
  try {
    if (navigator.share) { await navigator.share({ url }); return; }
    await navigator.clipboard.writeText(url); $("out-status").textContent = "Private link copied.";
  } catch (e) { if (e.name !== "AbortError") { $("out-priv-url").select(); $("out-status").textContent = "Copy the link above."; } }
}
$("out-private").onclick = outPrivate; $("out-priv-share").onclick = outPrivShare;

// The recipient: the link's fragment is kept in this browser (never sent) until they're signed in with their notebook open.
(function takeShareLink() {
  const m = location.hash.match(/^#s=([\w-]{22})\.([\w-]{43})$/);
  if (!m) return;
  history.replaceState(null, "", location.pathname + location.search);
  local(PENDING, `${m[1]}.${m[2]}`);
})();
const inboxKey = () => idCache.key;
let inboxItems = [];
async function claimShared() {
  const pend = local(PENDING);
  if (!pend) return;
  if (!MCrypto.session || !idCache) {
    status(MCrypto.session ? "Someone shared a piece with you: unlock your chats to open it." : "Someone shared a piece with you: sign in to open it. Only the first person to open it can read it.");
    return;
  }
  const [id, k] = pend.split(".");
  try {
    const { sealed } = await accountCall("/api/private-claim", { id });
    const piece = await MCrypto.unseal(unb64u(k), SHARE_INFO, sealed);
    await accountCall("/api/inbox", { op: "put", id, blob: await MCrypto.seal(inboxKey(), INBOX_INFO, piece) });
    await accountCall("/api/private-done", { id });
    local(PENDING, null);
    await loadInbox(); openShared(id);
  } catch (e) {
    if (e.code === "http_404" || e.code === "http_409") { local(PENDING, null); await loadInbox(); if (inboxItems.some((x) => x.id === id)) { openShared(id); return; } }
    status(e.code === "http_409" ? "That private link was already opened by someone else." : e.code === "http_404" ? "That private link no longer works." : `Couldn't open what was shared with you. ${plain(e)}`);
  }
}
async function loadInbox() {
  if (!MCrypto.session || !idCache) return;
  try {
    const { items } = await accountCall("/api/inbox", { op: "list" });
    inboxItems = [];
    for (const it of items || []) { try { inboxItems.push({ id: it.id, ...(await MCrypto.unseal(inboxKey(), INBOX_INFO, it.blob)) }); } catch (e) { /* not this notebook's */ } }
    inboxItems.sort((a, b) => (b.at || 0) - (a.at || 0));
  } catch (e) { inboxItems = []; }
  const nav = $("inbox"); nav.replaceChildren();
  for (const it of inboxItems) {
    const b = document.createElement("button"), m = (it.text || "").match(/^#\s+(.+)$/m);
    b.className = "chat-item"; b.textContent = m ? m[1] : it.kind === "essay" ? "A reflection" : "A dialogue";
    b.onclick = () => openShared(it.id); nav.append(b);
  }
  show("inbox-box", inboxItems.length > 0);
}
let ivNow = null;
function openShared(id) {
  ivNow = inboxItems.find((x) => x.id === id);
  if (!ivNow) return;
  drawPiece($("iv-piece"), ivNow.text, ivNow.kind, ivNow.name || NAME);
  $("iv").showModal();
}
$("iv-close").onclick = () => $("iv").close();
$("iv-pdf").onclick = () => { if (ivNow) printPiece(ivNow.text, ivNow.kind, ivNow.name || NAME, "iv"); };
$("iv-del").onclick = async () => {
  if (!ivNow) return;
  const it = ivNow; $("iv").close();
  await ask({ title: "Delete this?", body: "It's erased from what was shared with you, and can't be brought back.", ok: "Delete", danger: true,
    run: async () => { await accountCall("/api/inbox", { op: "delete", id: it.id }); await loadInbox(); } });
};
// Saves the conversation on the person's own device (the browser's print dialog: "Save as PDF"). Nothing is sent anywhere.
function printChat() {
  const t = document.title; document.title = `Ayigora ${NAME} conversation ${new Date().toLocaleDateString("en-CA")}`;
  window.print(); document.title = t;
}
$("save-pdf").onclick = () => { $("out").close(); printChat(); };
$("page-download").onclick = () => download(`${char.id}-page-${new Date().toLocaleDateString("en-CA")}.md`, pageText);
$("again").onclick = () => { if (APP) { newChat(); return; } channel = null; document.body.classList.remove("ending"); show("ended", false); show("exp-ready", !!me); show("exp-view", !!me); show("exp-delete-all", !!me); show("no-memory-box", !me); toSetup(); };
// Leaving mid-dialogue asks first; with accounts, a notebook dialogue asks only while it has unsaved turns.
// Going to sign in from a guest's chat never asks: the chat is carried (carryOut), and comes back in the account.
window.addEventListener("beforeunload", (e) => { if (!leaving && (!ACC || GUEST) && !$("chat").hidden && $("log").children.length > 1) e.preventDefault(); });
document.addEventListener("click", (e) => {
  const a = e.target.closest('a[href^="signin"]');
  if (a && GUEST) { leaving = true; carryOut(); setTimeout(() => { leaving = false; }, 3000); }
}, true);
$("save-chat").onclick = saveChat;
$("unsaved-save").onclick = saveUnsaved;
$("unsaved-drop").onclick = () => { local(UNSAVED, null); show("unsaved", false); };
$("signout").onclick = async () => { try { await accountCall("/api/signout"); } catch (e) { /* signed out here anyway */ } await devKey.drop(); signedOut(); location.reload(); };
verify();

// The landing's "From Discover": the listed pieces, so a visitor sees what comes of a conversation before starting one.
// While there are only a few, the links go straight to a piece rather than to a near-empty list.
(async () => {
  if (!window.Pieces || document.body.classList.contains("signed")) return;
  const rows = await Pieces.index();
  if (!rows || !rows.length) return;
  show("featured-box");
  if (rows.length <= 6) show("see-all", false);
  await Pieces.draw($("featured"), rows, { max: 6 });
  $("featured").dataset.n = Math.min(rows.length, 3);
  if (rows.length < 6) {                  // while Discover is short, the next tile is theirs to write
    const g = Pieces.el("a", { className: "pcard ghost", href: "#" }, Pieces.el("span", { className: "k", textContent: "Yours" }),
      Pieces.el("h3", { textContent: "Your piece goes here." }), Pieces.el("p", { textContent: "Every one here began as a conversation." }),
      Pieces.el("span", { className: "go", textContent: "Start yours →" }));
    g.onclick = (e) => { e.preventDefault(); toSetup(); };
    $("featured").append(g);
  }
})();
$("land-dock").onclick = () => toSetup();
document.querySelectorAll(".start-talk").forEach((b) => { b.onclick = () => { closeSheets(); $("choose").click(); }; });
// Signed out, after "Argue with this" on a piece: the landing says which piece the first chat will open from.
fromReady.then(() => {
  if (ACC && !local(SESSION) && local(PENDING)) {
    const s = $("from-strip"); s.hidden = false;
    s.textContent = "Someone shared a piece with you, privately. Sign in to read it: only the first person to open the link can, and the sender will see it was you.";
    return;
  }
  if (!fromPiece || !ACC || MCrypto.session) return;
  const s = $("from-strip"); s.hidden = false;
  s.append("You're about to argue with ", Object.assign(document.createElement("a"), { href: `read#${fromPiece.id}`, textContent: `“${fromPiece.title}”` }),
    ". Start talking and your chat opens from it.");
});
// A sheet (the proof, the arrangement, settings) is a panel over the page: Escape, or a click beside it, closes it.
const closeSheets = () => {
  const open = [...document.querySelectorAll("section.sheet")].filter((s) => !s.hidden);
  if (!open.length) return false;
  open.forEach((s) => { s.hidden = true; });
  if (location.hash) history.replaceState(null, "", location.pathname + location.search);
  return true;
};
addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheets(); });
// A sheet is a real dialog for keyboards and screen readers: named, modal, the page behind it inert, focus moved in
// (and kept in: Tab walks only the sheet) and given back to whatever opened it when it closes.
const sheetOpener = new Map();
for (const sh of document.querySelectorAll("section.sheet")) {
  sh.setAttribute("role", "dialog"); sh.setAttribute("aria-modal", "true"); sh.tabIndex = -1;
  const h = sh.querySelector(".shead h2, .shead h3"); if (h) { h.id = h.id || `${sh.id}-title`; sh.setAttribute("aria-labelledby", h.id); }
  new MutationObserver(() => {
    const behind = [document.querySelector("header"), document.querySelector("main"), $("foot"), $("side")].filter(Boolean);
    if (!sh.hidden) {
      sheetOpener.set(sh, document.activeElement);
      behind.forEach((el) => { el.inert = true; }); requestAnimationFrame(() => sh.focus({ preventScroll: true }));
    } else if (![...document.querySelectorAll("section.sheet")].some((x) => !x.hidden)) {
      behind.forEach((el) => { el.inert = false; });
      const back = sheetOpener.get(sh); sheetOpener.delete(sh);
      if (back && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
    }
  }).observe(sh, { attributes: true, attributeFilter: ["hidden"] });
}
addEventListener("click", (e) => {
  if (e.target.closest("section.sheet, dialog, [data-open], #badge, a[href^='#'], #open-settings, #choose, #toast")) return;
  if (document.querySelector("section.sheet:not([hidden])")) { closeSheets(); e.preventDefault(); }
}, true);
