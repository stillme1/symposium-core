// Sign-in: asks the server to email a one-time link (relay/accounts.py). The link opens index.html#signin=<token>,
// which trades it for a session. Turnstile runs here only when config.js names a site key.
"use strict";
const C = window.MIDWIFE_CONFIG, $ = (id) => document.getElementById(id);
let robot = "";
if (C.turnstileSiteKey) {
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
  $("send").disabled = true;
  try {
    const r = await fetch(C.apiBase + "/api/signin", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, turnstile: robot }) });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error || `the server answered ${r.status}`);
    $("sent-to").textContent = email; $("ask").hidden = true; $("sent").hidden = false;
  } catch (e) {
    $("error").textContent = e instanceof TypeError ? "The server didn't answer. It may be waking up: try again in a minute." : e.message;
    if (window.turnstile) { turnstile.reset(); robot = ""; }
  } finally { $("send").disabled = false; }
}
$("send").onclick = send;
$("email").onkeydown = (e) => { if (e.key === "Enter") send(); };
$("again").onclick = () => { $("sent").hidden = true; $("ask").hidden = false; $("email").focus(); };
