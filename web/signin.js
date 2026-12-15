// Sign-in: asks the server to email a one-time link and code (relay/accounts.py). The link opens index.html#signin=<token>,
// which trades it for a session. Turnstile runs here only when config.js names a site key. Or "Sign in with Google"
// (config.js googleClientId): Google's ID token is traded for a session here, and only the email is kept.
"use strict";
const C = window.MIDWIFE_CONFIG, $ = (id) => document.getElementById(id);
let robot = "";
const EMAIL = C.emailSignin !== false;        // config.js emailSignin: false hides the emailed link (and its robot check)
if (!EMAIL) { $("by-email").hidden = true; $("lede").textContent = "Free to start; no card, no password."; }
if (EMAIL && C.turnstileSiteKey) {
  window.onTurnstile = () => turnstile.render("#turnstile", { sitekey: C.turnstileSiteKey, callback: (t) => { robot = t; } });
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onTurnstile"; s.async = true;
  document.head.append(s);
}
async function send() {
  const email = $("email").value.trim();
  $("error").textContent = "";
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) { $("error").textContent = "That doesn't look like an email address."; return; }
  if (C.turnstileSiteKey && !robot) { $("error").textContent = "Wait for the check above to finish."; return; }
  $("send-link").disabled = true;
  try {
    const r = await fetch(C.apiBase + "/api/signin", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, turnstile: robot }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `the server answered ${r.status}`);
    $("sent-to").textContent = email; $("ask").hidden = true; $("sent").hidden = false; $("code").focus();
  } catch (e) {
    $("error").textContent = e instanceof TypeError ? "The server didn't answer. It may be waking up: try again in a minute." : String(e.message).replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, ".");
    if (window.turnstile && turnstile.reset) { turnstile.reset(); robot = ""; }   // (window.turnstile is also the #turnstile element)
  } finally { $("send-link").disabled = false; }
}
if (C.googleClientId) {
  window.onGoogle = () => {
    google.accounts.id.initialize({ client_id: C.googleClientId, callback: withGoogle });
    google.accounts.id.renderButton($("google"), { theme: "filled_black", size: "large", text: "continue_with", shape: "pill" });
    $("google").hidden = false; $("or").hidden = !EMAIL; $("google-note").hidden = false;
    $("lede").textContent = "Free to start; no card, no password. Continue with Google, or we'll email you a code.";
  };
  const g = document.createElement("script");
  g.src = "https://accounts.google.com/gsi/client"; g.async = true; g.onload = () => window.onGoogle();
  document.head.append(g);
}
function deviceId() {                         // the same random id the talking page uses (a guest's free conversation; sign-in)
  let d = null;
  try { d = localStorage.getItem("ayigora-device"); } catch (e) { /* storage off */ }
  if (!d) {
    d = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    try { localStorage.setItem("ayigora-device", d); } catch (e) { /* storage off */ }
  }
  return d;
}
async function withGoogle(res) {
  $("error").textContent = "";
  try {
    const r = await fetch(C.apiBase + "/api/session", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ google: res.credential, device: deviceId() }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `the server answered ${r.status}`);
    localStorage.setItem("ayigora-session", out.session);
    location.href = "./";
  } catch (e) {
    $("error").textContent = e instanceof TypeError ? "The server didn't answer. It may be waking up: try again in a minute." : String(e.message).replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, ".");
  }
}
if (EMAIL) $("no-google").hidden = true;
try { if (sessionStorage.getItem("ayigora-from")) $("from-note").hidden = false; } catch (e) { /* storage off */ }
try { if (localStorage.getItem("ayigora-carry")) $("carry-note").hidden = false; } catch (e) { /* storage off */ }
// Signed in from another tab (the emailed link): this one goes on to the app too, rather than waiting for a code.
addEventListener("storage", (e) => { if (e.key === "ayigora-session" && e.newValue) location.href = "./"; });
$("send-link").onclick = send;
$("email").onkeydown = (e) => { if (e.key === "Enter") send(); };
async function useCode() {                   // the emailed code, typed here: signs in this browser, wherever the email opens
  const code = $("code").value.replace(/\D/g, "");
  $("code-error").textContent = "";
  if (code.length !== 6) { $("code-error").textContent = "The code has 6 digits."; return; }
  $("use-code").disabled = true;
  try {
    const r = await fetch(C.apiBase + "/api/session", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: $("sent-to").textContent, code, device: deviceId() }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `the server answered ${r.status}`);
    localStorage.setItem("ayigora-session", out.session);
    location.href = "./";
  } catch (e) {
    $("code-error").textContent = e instanceof TypeError ? "The server didn't answer: try again in a minute." : String(e.message).replace(/^./, (c) => c.toUpperCase()).replace(/\.?$/, ".");
  } finally { $("use-code").disabled = false; }
}
$("use-code").onclick = useCode;
$("code").onkeydown = (e) => { if (e.key === "Enter") useCode(); };
$("code").oninput = () => { if ($("code").value.replace(/\D/g, "").length === 6) useCode(); };
$("again").onclick = () => { $("sent").hidden = true; $("ask").hidden = false; $("email").focus(); };
