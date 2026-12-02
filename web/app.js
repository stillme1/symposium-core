// Ayigora web chat. Flow: verify the enclave -> open or create the user's notebook (name + passphrase)
// -> encrypted chat -> end: today's page; notebook saved sealed; training text kept only if the user says yes.
"use strict";

const C = window.MIDWIFE_CONFIG;
const $ = (id) => document.getElementById(id);
const show = (id, on = true) => { $(id).hidden = !on; };
const status = (t) => { $("status").textContent = t || ""; };
// The characters on offer (web/config.js); the first is picked unless ?c=<id> picks another.
const QUERY = new URLSearchParams(location.search);
const CHARS = C.characters;
let char = CHARS.find((c) => c.id === QUERY.get("c")) || CHARS[0];
let NAME = char.name;           // the character's display name
// Test mode (?test=1): a banner, and a button to send the conversation to the builder, with consent each time.
const TEST = QUERY.get("test") === "1";
const mood = (m) => { document.body.classList.toggle("thinking", m === "thinking"); };

let enclaveKey = null, channel = null;
// The user's notebook (diary + relationship) is sealed: only the enclave can open it, with a key derived here from
// their name and passphrase. The host stores it under an id derived, separately, from the same two.
let me = null;            // { userId, key, create }: userId is this character's notebook id (crypto.js)
let idCache = null;       // { name, pass, base, key }: the slow derivation, kept so switching character is quick
let unfound = null;       // the same, for a name + passphrase with no notebook, until the user chooses to create it
let nbMode = "open";      // a new name and passphrase are offered a fresh start
let pageText = null, training = null;
let explainOn = false;    // whether this character offers "Explain"
let moveOnOn = false;     // whether this character offers "Step back" (the move_on request)
let insightOn = false;    // whether this character offers "Insight" (an outside reader)
let explainMore = true;

// ---------------------------------------------------------------- 1. verify the server
// Checks the server's signed document, fresh each time (also after a restart: a new enclave has a new key).
async function attest() {
  const nonce = MCrypto.rand(32);
  const res = await hello(nonce);
  if (res.error) throw new Error(res.error);
  const dev = res.dev === true;
  if (dev && !C.allowDev) throw new Error("the server is in dev mode (not an enclave)");
  const rootSha256 = dev ? res.dev_root_sha256 : Attest.AWS_ROOT_SHA256;
  // Only the builds listed in config.js, which the public CI reproduced from the commit named beside each.
  const expected = dev ? [res.dev_pcr0] : C.builds.map((b) => b.pcr0);
  const out = await Attest.verifyAttestation(MCrypto.unb64(res.attestation), { expectedPcr0: expected, nonce, rootSha256 });
  enclaveKey = out.publicKey;
  return { out, dev };
}

async function verify() {
  const badge = $("badge");
  try {
    const { out, dev } = await attest();
    badge.className = "badge " + (dev ? "warn" : "ok");
    $("badge-text").textContent = dev ? "Dev mode: NOT private" : "Verified: operators can't read this";
    $("proof-text").textContent = dev
      ? "This server isn't running in an enclave yet. Its proof is signed by a test key, so it proves nothing: the people running it could read what you write. Don't share anything private here."
      : "Yes, it's verified that they can't. The server proved it runs a published build inside an AWS Nitro Enclave.";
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
    if (!(await resumeSaved())) show("setup");
  } catch (e) {
    if (e.asleep) { badge.className = "badge warn"; $("badge-text").textContent = "The server didn't wake up"; status("");
      $("proof-text").textContent = "It may still be starting. Try again in a minute."; show("retry"); show("proof"); return; }
    badge.className = "badge bad";
    $("badge-text").textContent = "Not verified: don't use";
    $("proof-text").textContent = `This server could NOT prove it runs the published code in an enclave (${e.name}: ${e.message}). Don't talk to it.`;
    show("proof");
  }
}

const helloOnce = (nonce) => fetch(C.apiBase + "/api/hello", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ nonce: MCrypto.b64(nonce) }), signal: AbortSignal.timeout(10000) }).then((r) => r.json());

// The server stops itself when nobody has talked for a while. If it can't be reached at all, wake it and wait.
async function hello(nonce) {
  try { return await helloOnce(nonce); }
  catch (e) { if (!C.wakeUrl || !(e instanceof TypeError || e.name === "TimeoutError")) throw e; }
  const start = Date.now(), EXPECT = 60;                    // waking usually takes 20 to 60 seconds
  const tick = () => {                                       // a countdown, updated every second
    const left = EXPECT - Math.round((Date.now() - start) / 1000);
    status(left > 0 ? `Waking the server up… about ${left} s left` : left > -60 ? "Waking the server up… almost there"
                    : "Waking the server up… taking longer than usual");
  };
  tick(); const timer = setInterval(tick, 1000);
  try {
    while (Date.now() - start < 300000) {
      fetch(C.wakeUrl, { method: "POST" }).catch(() => {});   // again each time: a server still stopping can't start yet
      await new Promise((ok) => setTimeout(ok, 5000));
      try { const res = await helloOnce(nonce); status(""); return res; } catch (e) { /* not up yet */ }
    }
  } finally { clearInterval(timer); }
  throw Object.assign(new Error("the server didn't wake up"), { asleep: true });
}

// The enclave puts the SHA-256 of each character's private instructions (its pack) into the signed document.
function packFingerprints(userData) {
  try {
    const list = Object.entries(JSON.parse(new TextDecoder().decode(userData)).packs || {});
    return list.length ? list : [["instructions", "none loaded"]];
  } catch (e) { return [["instructions", "not reported"]]; }
}

// ---------------------------------------------------------------- the character
function pickChar(id) {
  char = CHARS.find((c) => c.id === id) || CHARS[0]; NAME = char.name;
  document.title = `Ayigora · ${NAME}`; $("title").textContent = NAME;
  $("blurb").hidden = !char.blurb;
  if (char.blurb) $("blurb").textContent = char.blurb;
  document.querySelectorAll(".cname").forEach((e) => { e.textContent = NAME; });
  const r = document.querySelector(`#who input[value="${char.id}"]`); if (r) r.checked = true;
}
function buildChooser() {
  if (CHARS.length < 2) return;
  $("who").append("Talk with:");
  for (const c of CHARS) {
    const l = document.createElement("label"), r = document.createElement("input");
    r.type = "radio"; r.name = "who"; r.value = c.id; r.checked = c.id === char.id;
    r.onchange = () => {                     // another character keeps another notebook: open it again
      pickChar(c.id);
      if (me) { me = null; unfound = null; show("exp-ready", false); show("exp-form"); $("exp-error").textContent = ""; }
    };
    l.append(r, " " + c.name);
    $("who").append(l);
  }
}

// ---------------------------------------------------------------- 2. the notebook
async function expCall(msg) {             // one-off request about their experience, on its own channel, closed after it
  const ch = await MCrypto.openChannel(enclaveKey, C.apiBase, me.userId);
  return ch.send({ ...msg, character: char.id, user_key: MCrypto.b64(me.key), close: true });
}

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
      $("exp-share").checked = v.settings.share_diary !== false;
      status(nbMode === "new" ? "You already have a notebook with that name and passphrase, so it's open." : "");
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
  } catch (e) { $("exp-error").textContent = e.message; me = null; status(""); }
}

function notebookReady() {
  show("exp-form", false); show("exp-create-instead", false); show("exp-ready"); show("exp-entries", false);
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
        const m = document.createElement("small"); m.textContent = `${e.where} · seen ${e.count}×`;
        const b = document.createElement("button"); b.className = "link danger"; b.textContent = "Delete";
        b.onclick = async () => {
          if (!confirm("Delete this entry? It can't be undone.")) return;
          try { await expCall({ type: "experience_delete", kind, entry: e.id }); row.remove(); }
          catch (err) { status(`Not deleted: ${err.message}`); }
        };
        row.append(t, m, b); box.append(row);
      }
      if (nb.archived) { const p = document.createElement("p"); p.className = "small"; p.textContent = `${nb.archived} older entries are archived.`; box.append(p); }
    }
  } catch (e) { box.textContent = `Couldn't open: ${e.message}`; }
}

async function setShare() {
  if (!me || me.create) return;          // new experience takes the setting when first saved
  try { await expCall({ type: "experience_settings", share_diary: $("exp-share").checked }); status("Saved."); }
  catch (e) { status(`Not saved: ${e.message}`); }
}

async function deleteAll() {
  if (!confirm(`Delete your notebook with ${NAME}, everything in it, and every backup? Nothing of you will be remembered. This can't be undone.`)) return;
  try {
    await expCall({ type: "experience_delete_all" });
    me = null; show("exp-ready", false); status("Everything is deleted.");
  } catch (e) { status(`Couldn't delete: ${e.message}`); }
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
  if (text === "…") { li.classList.add("dots"); li.setAttribute("aria-label", "thinking"); for (let i = 0; i < 3; i++) li.append(document.createElement("span")); mood("thinking"); }
  else li.textContent = text;
  $("log").append(li); toBottom(who === "me"); return li;
}
const SPEAKER_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
function settle(li, text, cls = "socrates") {
  li.className = cls; li.textContent = text; mood(null);
  document.querySelectorAll("#log .explain").forEach((b) => b.remove());   // only on the latest reply
  if (cls === "socrates") {
    const acts = document.createElement("div"); acts.className = "acts";
    if (speakOn) {
      const sp = document.createElement("button"); sp.className = "speak"; sp.type = "button"; sp.innerHTML = SPEAKER_ICON;
      sp.setAttribute("aria-label", "Read aloud"); sp.onclick = () => speak(text, sp); acts.append(sp);
    }
    if (explainOn && explainMore) {
      const b = document.createElement("button"); b.className = "explain"; b.type = "button"; b.textContent = "Explain";
      b.title = "Zoom in: say that again, step by step";
      b.onclick = () => explainLast(b); acts.append(b);
    }
    if (moveOnOn) {                          // zoom out: back to the bigger question this thread came from
      const m = document.createElement("button"); m.className = "explain moveon"; m.type = "button"; m.textContent = "Step back";
      m.title = "Zoom out: back to the bigger question"; m.onclick = () => moveOn(m); acts.append(m);
    }
    if (insightOn && document.querySelector("#log li.me")) {                         // an outside reader's view of where they stand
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
    blob() {                                    // the whole reply's audio, once it has all arrived (the reel kit)
      return new Blob(parts.filter((p) => p && p.ended).flatMap((p) => p.chunks), { type: "audio/mpeg" });
    },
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
function audioFor(text, person = false) {   // person: one of the person's own lines, in a second voice (reel kit)
  const key = person ? "\u0000person:" + text : text;
  if (!audioCache.has(key)) {
    const s = audioStream();
    channel.send(person ? { type: "speak", text, as: "person" } : { type: "speak", text }, undefined, (r) => s.record(r))
      .then(() => s.end(), (e) => { s.fail(e); audioCache.delete(key); });   // a failed one can be tried again
    audioCache.set(key, s);
  }
  return audioCache.get(key);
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
  catch (e) { if (me === playing) status(`Couldn't read it aloud (${e.message}).`); }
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
    mic = null; $("mic").classList.remove("on"); $("mic").setAttribute("aria-label", "Speak instead of typing"); status(`Microphone: ${e.message}`);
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
  $("talk").textContent = "Stop talking"; $("talk").classList.add("on"); $("mic").hidden = true;
  // On a computer, voice stays on the chat page (the call shrinks to a bar); on a phone it takes the screen.
  miniCall(matchMedia("(min-width: 760px) and (pointer: fine)").matches); show("call"); document.body.classList.add("calling"); callClock(true); caption("");
  talkState(busy ? "thinking" : "idle");
  keepAwake();
  voiceToken().catch((e) => stopTalk(`Talk couldn't start (${e.message}).`));   // ready before the first press
}
function stopTalk(why) {
  if (!talkOn) return;
  talkOn = false; talkState(null); stopSpeaking();
  const r = rec; rec = null; if (r) dropRecording(r);
  $("talk").textContent = "Talk"; $("talk").classList.remove("on"); $("mic").hidden = !voiceOn;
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
  const r = rec = { ws: null, mr: null, stream: null, heard: "", interim: "", held: [], all: [], locked: false, closed: false };
  talkState("recording"); caption("", true);
  try {
    const tokenP = voiceToken();
    const stream = r.stream = await navigator.mediaDevices.getUserMedia({ audio: MIC });
    if (r.closed) { stream.getTracks().forEach((x) => x.stop()); return; }
    const mr = r.mr = new MediaRecorder(stream);
    mr.ondataavailable = (e) => { if (!e.data.size) return; r.all.push(e.data); if (r.ws && r.ws.readyState === 1) r.ws.send(e.data); else r.held.push(e.data); };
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
    stopTalk(`The microphone couldn't start (${e.message}).`);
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
  talkTurn(text, r.all.length ? new Blob(r.all, { type: (r.mr && r.mr.mimeType) || "audio/webm" }) : null);
}
async function talkTurn(text, clip) {
  busy = true; talkState("thinking");
  const r = await send(text, "talk");
  busy = false;
  if (r.reply && clip) keepForReel(text, clip, r.reply, r.audio);
  if (!talkOn) return;
  if (r.error || r.closed) { stopTalk(r.error ? `Talk stopped (${r.error}).` : ""); return; }
  if (rec) return;                                    // they're already talking again: its voice was skipped
  try { await r.played; }
  catch (e) { stopTalk(`Talk stopped: the reply couldn't be read aloud (${e.message}).`); return; }
  if (talkOn && !busy && !rec) talkState("idle");
}

function notice(text) {                    // from the service, not from the character
  const li = document.createElement("li"); li.className = "notice"; li.textContent = text;
  $("log").append(li); toBottom();
}
async function explainLast(btn) {
  btn.remove(); $("send").disabled = true; stopSpeaking();
  const li = addLine("…", "socrates thinking");
  try { const r = await talk({ type: "explain" }); keep(r); explainMore = r.explain === true; settle(li, r.reply); prefetch(r.reply); }
  catch (e) { settle(li, `(Couldn't explain: ${e.message})`, "socrates thinking"); }
  if (!$("input").disabled) { $("send").disabled = false; $("input").focus(); }
}

async function moveOn(btn) {
  document.querySelectorAll("#log .explain").forEach((b) => b.remove()); $("send").disabled = true; stopSpeaking();
  const li = addLine("…", "socrates thinking");
  try { const r = await talk({ type: "move_on" }); keep(r); explainMore = r.explain === true; settle(li, r.reply); prefetch(r.reply); }
  catch (e) { settle(li, `(Couldn't step back: ${e.message})`, "socrates thinking"); }
  if (!$("input").disabled) { $("send").disabled = false; $("input").focus(); }
}

async function insightNow(btn) {             // not the character: shown apart, and never read aloud
  btn.remove(); $("send").disabled = true; stopSpeaking();
  const li = addLine("…", "socrates thinking");
  try {
    const r = await talk({ type: "insight" }); keep(r);
    if (!r.reply) throw new Error(r.error || "nothing yet");
    li.className = "insight"; li.textContent = ""; mood(null);
    const h = document.createElement("div"); h.className = "insight-label"; h.textContent = "Insight · an outside view";
    const body = document.createElement("div");
    r.reply.replace(/\*\*/g, "").split(/\n+/).forEach((line) => {
      const p = document.createElement("p"); p.className = /^\s*[-•]\s/.test(line) ? "ins-item" : "ins-line";
      p.textContent = line.replace(/^\s*[-•]\s*/, ""); body.append(p);
    });
    li.append(h, body); toBottom();
  } catch (e) { li.remove(); mood(null); notice(`Couldn't get an insight: ${e.message}`); }
  if (!$("input").disabled) { $("send").disabled = false; $("input").focus(); }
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
  if (!memoryChat) try { sessionStorage.setItem(SAVED, saved); } catch (e) { /* storage off: memory only */ }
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
  try { return await channel.send(obj, onDelta, onRecord); }
  catch (e) { if (!saved || !restarted(e)) throw e; }
  status("The server restarted. Picking up where you left off…");
  try { await attest(); }
  catch (e) {                              // asleep: the copy is kept, to try again later; anything else is a failed proof
    status("");
    if (!e.asleep) { $("badge").className = "badge bad"; $("badge-text").textContent = "Not verified: don't use"; cantResume(e); }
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
  notice(`This conversation couldn't be continued (${e.message}). What you wrote is still above, to copy.`);
  const b = document.createElement("button"); b.textContent = "Start a fresh conversation"; b.className = "ghost";
  b.onclick = () => { channel = null; show("chat", false); document.body.classList.remove("talking"); show("setup"); };
  const li = document.createElement("li"); li.className = "notice"; li.append(b); $("log").append(li); toBottom(true);
  $("input").disabled = true; $("send").disabled = true; $("sum").disabled = true;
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
  let blob = null;
  try { blob = sessionStorage.getItem(SAVED); } catch (e) { /* storage off */ }
  if (!blob) return false;
  memoryChat = false;
  try {
    const res = await resumeOn(await MCrypto.openChannel(enclaveKey, C.apiBase, null), blob);
    pickChar(res.character);
    show("chat"); $("log").innerHTML = ""; document.body.classList.add("talking");
    for (const [who, text] of res.log || []) { if (who === "me") addLine(text, "me"); else settle(addLine("", "socrates"), text); }
    reel = []; let mine = null;                  // the reel keeps the whole conversation (recordings made before the reload are gone)
    for (const [who, text] of res.log || []) { if (who === "me") mine = text; else if (mine !== null) { reel.push({ me: { text: mine, blob: null }, ai: { text, blob: null } }); mine = null; } }
    $("reel").hidden = !reel.length;
    ready(res);
    if (res.closed) { $("input").disabled = true; $("send").disabled = true; $("sum").disabled = true; }
    else $("input").focus();
    return true;
  } catch (e) {
    forget(); status(`Your earlier conversation couldn't be continued (${e.message}). You can start a fresh one.`);
    return false;
  }
}

async function start(memory) {
  show("setup", false); show("chat"); $("log").innerHTML = ""; document.body.classList.add("talking");
  forget(); memoryChat = memory; reel = []; $("reel").hidden = true;
  $("input").disabled = false; $("send").disabled = false; $("sum").disabled = false;
  const wait = addLine("…", "socrates thinking");
  try {
    channel = await MCrypto.openChannel(enclaveKey, C.apiBase, memory ? me.userId : null);
    const msg = { type: "start", character: char.id, memory, today: new Date().toLocaleDateString("en-CA") };
    if (TEST) msg.test = true;
    if (memory) Object.assign(msg, { user_key: MCrypto.b64(me.key), create: me.create, share_diary: $("exp-share").checked });
    const res = await channel.send(msg);
    keep(res); ready(res);
    if (memory) me.create = false;
    settle(wait, res.reply); $("input").focus();
  } catch (e) { settle(wait, `Couldn't start: ${e.message}`, "socrates thinking"); }
}

let unsent = null;                         // { text, me, li }: the last message whose reply was interrupted
async function say(ev) {
  ev.preventDefault();
  const voiced = spokeLast; spokeLast = false;
  if (mic) stopDictation(false);
  if (tailing) { tailing.live = false; tailing = null; }
  const text = $("input").value.trim();
  if (!text) return;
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
  $("send").disabled = true;
  if (unsent && unsent.text === text) { unsent.li.remove(); }   // sent again: its bubble is already there
  else addLine(text, "me");
  const mine = unsent && unsent.text === text ? unsent.me : $("log").lastElementChild;
  unsent = null;
  const li = addLine("…", "socrates thinking");
  const audio = how === "talk" ? audioStream() : null, out = {};
  if (audio) { stopSpeaking(); out.played = playAudio(audio, playing); out.played.catch(() => {}); }
  let shown = "";
  try {
    explainMore = true; $("sum").disabled = false;
    const res = await talk(audio ? { type: "say", text, speak: true } : { type: "say", text }, (delta) => {
      if (delta === null) { shown = ""; li.textContent = ""; return; }
      if (!shown) { li.className = "socrates"; li.textContent = ""; }
      shown += delta; li.textContent = shown; toBottom();
      if (audio && talkOn) caption(shown);
    }, audio && ((r) => audio.record(r)));
    if (audio) audio.end();
    keep(res);
    if (res.reply) settle(li, res.reply); else { li.remove(); mood(null); }   // closed: a notice, no reply
    if (audio) { if (res.reply) { audioCache.set(res.reply, audio); out.reply = res.reply; out.audio = audio; } }   // the speaker replays it
    else if (how === "voiced" && speakOn && !mic) speak(res.reply, li.querySelector(".speak"));   // never over an open mic
    else prefetch(res.reply);
    if (res.reply && !audio) { reel.push({ me: { text, blob: null }, ai: { text: res.reply, blob: null } }); $("reel").hidden = false; }
    if (res.warning) notice(res.warning);
    if (res.closed) { $("input").disabled = true; $("send").disabled = true; $("sum").disabled = true; out.closed = true; return out; }
    const t = res.timing_ms;
    if (t) $("timing").textContent = `first words ${(t.first_words / 1000).toFixed(1)}s · done ${(t.done / 1000).toFixed(1)}s`;
  } catch (e) {
    if (audio) audio.fail(e);
    settle(li, `${shown ? shown + "\n\n" : ""}(Interrupted: ${e.message}.${$("input").disabled ? "" : " Try again."})`, "socrates thinking");
    $("input").value = text; unsent = { text, me: mine, li }; out.error = e.message;
  }
  if (!$("input").disabled) { $("send").disabled = false; if (how !== "talk") $("input").focus(); }
  return out;
}

async function sumUp() {
  $("sum").disabled = true;                 // once per exchange; writing again re-enables it
  const wait = addLine("…", "socrates thinking");
  try {
    const r = await talk({ type: "summary" }); keep(r);
    if (r.reply) { explainMore = r.explain === true; settle(wait, r.reply); } else { wait.remove(); mood(null); }   // "Explain" explains the summary
  }
  catch (e) { settle(wait, e.message, "socrates thinking"); }
}

// ---------------------------------------------------------------- 4. end
async function end() {
  stopTalk();
  show("chat", false); show("ended"); document.body.classList.remove("talking"); status("Writing up today's page…"); mood("thinking");
  let res;
  try { res = await talk({ type: "end" }); } catch (e) { mood(null); status(`Couldn't finish: ${e.message}`); return; }
  mood(null);
  if (res.retry) {                         // the notebook couldn't be updated: the dialogue stays open, to end again
    show("ended", false); show("chat"); document.body.classList.add("talking"); status("");
    notice(`Your notebook wasn't updated (${res.experience_error}). Nothing is lost: press "End the dialogue" again in a moment.`);
    return;
  }
  forget();
  status(res.experience_error ? `Your notebook wasn't updated: ${res.experience_error}` : "");
  pageText = res.page;
  show("page-box", !!res.page); $("page").textContent = res.page || "";
  show("exp-saved", !!res.saved);
  training = res.placeholder;
  show("ph-box", !!training); $("placeholder").textContent = training ? training.text : "";
  $("ph-status").textContent = "";
}

// Test mode: the enclave shows the exact text it would send (the conversation as the person saw it); only after they
// confirm does it release that text, once, to the operator. Off unless the page was opened with ?test=1.
async function shareConversation() {
  $("share-send").disabled = true; $("share-status").textContent = "";
  try {
    const r = await talk({ type: "share_preview" });
    if (r.error) throw new Error(r.error);
    $("share-text").textContent = r.text; $("share-send").disabled = false; $("share").showModal();
  } catch (e) { status(`Couldn't prepare it: ${e.message}`); }
}
async function shareConfirmed() {
  $("share-send").disabled = true;
  try { await channel.send({ type: "share" }); $("share").close(); status("Sent to the builder. Thank you."); }
  catch (e) { $("share-status").textContent = `Not sent (${e.message}).`; $("share-send").disabled = false; }
}

// The enclave releases the exact text it showed, once, through the encrypted channel; the page can't change it.
async function keepTraining() {
  $("ph-send").disabled = true;
  try {
    await channel.send({ type: "keep_training" });
    $("ph-status").textContent = "Kept. Thank you.";
  } catch (e) { $("ph-status").textContent = `Not kept (${e.message}).`; $("ph-send").disabled = false; }
}

// ---------------------------------------------------------------- reel kit
// The page keeps, in this tab's memory only, each turn. In Talk mode that is the person's own recording and the
// character's spoken reply; for a typed turn, the kit has both sides read aloud, the person's in a second voice. "Reel kit" downloads them as numbered clips with the gaps between turns already gone,
// plus a transcript and captions timed as if the clips were laid end to end, for an editor such as CapCut.
// Nothing is sent anywhere; leaving the conversation drops it.
let reel = [];
function keepForReel(text, clip, reply, audio) {
  const turn = { me: { text, blob: clip }, ai: { text: reply, blob: null } };
  reel.push(turn); $("reel").hidden = false;
  if (audio) audio.part(0).then(async () => { for (let i = 0; await audio.part(i); i++); turn.ai.blob = audio.blob(); }).catch(() => {});
}
async function clipSeconds(blob) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer()); ctx.close(); return buf.duration;
  } catch (e) { return 0; }
}
function srtTime(s) {
  const ms = Math.round(s * 1000), p = (n, w) => String(n).padStart(w, "0");
  return `${p(Math.floor(ms / 3600000), 2)}:${p(Math.floor(ms / 60000) % 60, 2)}:${p(Math.floor(ms / 1000) % 60, 2)},${p(ms % 1000, 3)}`;
}
function captionLines(text, start, dur, who, out) {      // ~6 words a line, timed by share of words
  const words = text.split(/\s+/).filter(Boolean); if (!words.length || !dur) return;
  for (let i = 0; i < words.length; i += 6) {
    const chunk = words.slice(i, i + 6);
    const a = start + dur * (i / words.length), b = start + dur * (Math.min(i + 6, words.length) / words.length);
    out.push(`${out.length + 1}\n${srtTime(a)} --> ${srtTime(b)}\n${who}: ${chunk.join(" ")}\n`);
  }
}
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function zip(files) {                                    // [{name, data: Uint8Array}] -> Blob (stored, no compression)
  const enc = new TextEncoder(), parts = [], central = []; let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), n = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [8, 0, 2], [14, crc, 4], [18, n, 4], [22, n, 4], [26, name.length, 2]].forEach(([o, v, w]) => w === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
    parts.push(new Uint8Array(h.buffer), name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [16, crc, 4], [20, n, 4], [24, n, 4], [28, name.length, 2], [42, off, 4]].forEach(([o, v, w]) => w === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true));
    central.push(new Uint8Array(c.buffer), name);
    off += 30 + name.length + n;
  }
  const size = central.reduce((s, x) => s + x.length, 0), e = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, off, 4]].forEach(([o, v, w]) => w === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true));
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: "application/zip" });
}
async function reelKit() {
  const files = [], srt = [], lines = []; let t = 0, k = 0;
  const ext = (b) => (/mp4|m4a|aac/.test(b.type) ? "m4a" : /ogg/.test(b.type) ? "ogg" : /mpeg/.test(b.type) ? "mp3" : "webm");
  for (const turn of reel) {
    for (const [who, side] of [["You", turn.me], [NAME, turn.ai]]) {
      lines.push(`${who}: ${side.text}`);
      if (!side.blob) {                                   // a typed turn: both sides read aloud, in two voices
        try { const s = audioFor(side.text, who === "You"); for (let i = 0; await s.part(i); i++); side.blob = s.blob(); }
        catch (e) { notice(`One line couldn't be read aloud for the reel (${e.message}).`); }
      }
      if (!side.blob || !side.blob.size) continue;
      k++;
      const dur = await clipSeconds(side.blob);
      files.push({ name: `${String(k).padStart(2, "0")}_${who === "You" ? "you" : "ai"}.${ext(side.blob)}`, data: new Uint8Array(await side.blob.arrayBuffer()) });
      captionLines(side.text, t, dur, who, srt); t += dur;
    }
  }
  const enc = new TextEncoder();
  files.push({ name: "transcript.txt", data: enc.encode(lines.join("\n\n") + "\n") });
  files.push({ name: "captions.srt", data: enc.encode(srt.join("\n")) });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(zip(files)); a.download = `${char.id}-reel-kit.zip`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------------------------------------------------------------- reel video
// "Make a reel": the person's lines come back tidied from the enclave (slips of speech fixed, meaning kept) for them
// to check and change; then this page makes a 9:16 video of the conversation, on this device: a title card, both
// sides' audio with long pauses cut, at 1.25x (the browser keeps the pitch), captions timed to the audio. The video
// is recorded as it plays, so it takes about as long as it lasts. Two drawn figures face the viewer: the speaker lit,
// mouth moving with the voice; the listener dimmed; the caption in a speech bubble. Nothing is uploaded.
const REEL = { speed: 1.1, gap: 0.4, title: 3.5, zoom: 0.05, w: 1080, h: 1920 };
let reelTidy = null;
let reelStory = null, reelStoryFor = -1, reelStoryWriting = null;   // the story, the conversation length it's for, one in flight
const reelMode = () => (document.querySelector('input[name="reel-mode"]:checked') || {}).value || "asis";
async function reelOpen() {
  if (!reel.length) return;
  $("reel-status").textContent = "Tidying your lines…"; $("reel-make").disabled = true;
  $("reel-canvas").hidden = true; $("reel-lines").textContent = ""; $("reel-dlg").showModal();
  document.querySelector('input[name="reel-mode"][value="asis"]').checked = true;
  reelTidy = null;
  if (reelStoryFor !== reel.length) { reelStory = null; reelStoryWriting = null; }   // a story costs: kept until the chat grows
  try { reelTidy = await channel.send({ type: "tidy" }); } catch (e) { /* the originals, as said */ }
  const tidied = new Map((reelTidy && reelTidy.said || []).map((t, i) => [t, reelTidy.lines[i]]));
  for (const turn of reel) turn.me.tidy = tidied.get(turn.me.text) || turn.me.text;
  $("reel-ai-voice").checked = !reel.every((t) => t.me.blob);   // all spoken: their own voice; else one voice throughout
  reelShow();
}
function reelStoryStep(r) { if (r.progress) { reelStoryStep.last = r.progress; if (reelStoryStep.show) reelStoryStep.show(r); } }
async function reelShow() {                       // the lines to check, for the chosen mode
  const story = reelMode() === "story";
  $("reel-lines").textContent = ""; $("reel-ai-voice-row").hidden = story; $("reel-make").disabled = true;
  if (story && !reelStory) {
    $("reel-status").textContent = "Writing the story… this takes several minutes.";
    const step = (r) => { if (r.progress && reelMode() === "story") $("reel-status").textContent = `${r.progress}… this takes several minutes.`; };
    if (!reelStoryWriting) {                       // never a second paid run while one is being written
      const n = reel.length; reelStoryStep.last = null;
      reelStoryWriting = channel.send({ type: "story" }, undefined, (r) => reelStoryStep(r));
      reelStoryWriting.then((r) => { reelStory = r; reelStoryFor = n; }, () => {}).finally(() => { reelStoryWriting = null; });
    } else if (reelStoryStep.last) $("reel-status").textContent = `${reelStoryStep.last}… this takes several minutes.`;
    reelStoryStep.show = step;
    try { reelStory = await reelStoryWriting; }
    catch (e) { $("reel-status").textContent = `The story couldn't be written (${e.message}). Try again, or use the conversation as it happened.`; return; }
    if (reelMode() !== "story") return;           // they switched back meanwhile
  }
  if (story) {
    $("reel-title").value = reelStory.title || "";
    for (const line of reelStory.lines) {
      const who = document.createElement("p"); who.className = "small orig"; who.textContent = line.who === "me" ? "You" : NAME;
      const t = document.createElement("textarea"); t.value = line.text; t.dataset.who = line.who; t.dataset.orig = line.text;
      $("reel-lines").append(who, t);
    }
  } else {
    $("reel-title").value = (reelTidy && reelTidy.title) || "";
    for (const turn of reel) {
      const t = document.createElement("textarea"); t.value = turn.me.tidy;
      const o = document.createElement("p"); o.className = "small orig";
      o.textContent = turn.me.tidy === turn.me.text ? "As you said it." : `You said: ${turn.me.text}`;
      $("reel-lines").append(t, o);
    }
  }
  $("reel-status").textContent = ""; $("reel-make").disabled = false;
}
async function fullAudio(text, person) {
  const s = audioFor(text, person); for (let i = 0; await s.part(i); i++); return s.blob();
}
function trimPauses(ctx, buf) {               // pauses over 0.45 s shrink to 0.25 s; ends trimmed to 0.1 s
  const d = buf.getChannelData(0), sr = buf.sampleRate, win = Math.round(sr * 0.02), n = Math.floor(d.length / win);
  const loud = [];
  for (let i = 0; i < n; i++) { let e = 0; for (let k = i * win; k < (i + 1) * win; k++) e += d[k] * d[k]; loud.push(Math.sqrt(e / win) > 0.0126); }
  const keep = []; let i = 0;
  while (i < n) {
    let j = i; while (j < n && loud[j] === loud[i]) j++;
    const len = j - i, edge = i === 0 || j === n;
    keep.push([i, loud[i] ? len : Math.min(len, Math.round((edge ? 0.1 : len > 22 ? 0.25 : len * 0.02) / 0.02))]);
    i = j;
  }
  const total = keep.reduce((s, [, l]) => s + l, 0) * win;
  if (!total) return buf;
  const out = ctx.createBuffer(buf.numberOfChannels, total, sr);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const src = buf.getChannelData(c), dst = out.getChannelData(c); let o = 0;
    for (const [start, l] of keep) { dst.set(src.subarray(start * win, (start + l) * win), o); o += l * win; }
  }
  return out;
}
function wav(buf) {
  const ch = buf.numberOfChannels, n = buf.length, v = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * ch * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, buf.sampleRate, true);
  v.setUint32(28, buf.sampleRate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * ch * 2, true);
  const data = [...Array(ch)].map((_, c) => buf.getChannelData(c)); let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) { v.setInt16(o, Math.max(-1, Math.min(1, data[c][i])) * 0x7fff, true); o += 2; }
  return new Blob([v.buffer], { type: "audio/wav" });
}
function reelChunks(text) {                    // caption pieces of up to about 16 words, sentence by sentence
  const out = [];
  for (const s of text.split(/(?<=[.?!])\s+/)) {
    const w = s.split(/\s+/).filter(Boolean); if (!w.length) continue;
    const size = Math.ceil(w.length / Math.max(1, Math.round(w.length / 16)));
    for (let i = 0; i < w.length; i += size) out.push(w.slice(i, i + size).join(" "));
  }
  return out.length ? out : [text];
}
function reelBackground() {
  const c = document.createElement("canvas"); c.width = REEL.w; c.height = REEL.h; const g = c.getContext("2d");
  g.fillStyle = "#07060f"; g.fillRect(0, 0, REEL.w, REEL.h);
  for (const [x, y, r, col] of [[250, 350, 900, "rgba(70,40,120,.75)"], [900, 1650, 900, "rgba(20,70,110,.7)"]]) {
    const rg = g.createRadialGradient(x, y, 0, x, y, r); rg.addColorStop(0, col); rg.addColorStop(1, "rgba(7,6,15,0)");
    g.fillStyle = rg; g.fillRect(0, 0, REEL.w, REEL.h);
  }
  return c;
}
function reelText(g, text, y, size, weight, color, maxw) {
  g.font = `${weight} ${size}px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  const lines = []; let cur = "";
  for (const w of text.split(/\s+/)) { const t = cur ? cur + " " + w : w; if (g.measureText(t).width <= maxw || !cur) cur = t; else { lines.push(cur); cur = w; } }
  if (cur) lines.push(cur);
  const lh = size * 1.32, top = y - (lines.length * lh) / 2;
  g.fillStyle = color; g.textAlign = "center"; g.textBaseline = "middle";
  lines.forEach((l, i) => g.fillText(l, REEL.w / 2, top + i * lh + lh / 2));
  return top;
}
// The reel's figures: original flat drawings, made in code. s: scale (1 = head about 300 px wide). mouth: 0..1 open. blink: 0..1 closed.
function ell(g, x, y, rx, ry, fill, rot = 0) { g.beginPath(); g.ellipse(x, y, rx, ry, rot, 0, Math.PI * 2); g.fillStyle = fill; g.fill(); }
function eyes(g, x, y, s, gap, blink, look, brow, browW, browTilt) {
  for (const d of [-1, 1]) {
    const ex = x + d * gap * s, open = Math.max(0.08, 1 - blink);
    ell(g, ex, y, 15 * s, 15 * s * open, "#fdfaf3");
    if (open > 0.3) ell(g, ex + look * 5 * s, y + 1 * s, 8 * s, 8 * s * open, "#1b1420");
    g.save(); g.translate(ex, y - 34 * s); g.rotate(d * browTilt); g.fillStyle = brow;
    g.beginPath(); g.roundRect(-browW * s / 2, -6 * s, browW * s, 12 * s, 6 * s); g.fill(); g.restore();
  }
}
function mouthShape(g, x, y, s, open, w, lip) {
  const h = 4 * s + open * 26 * s;
  g.beginPath(); g.ellipse(x, y, w * s, h, 0, 0, Math.PI * 2); g.fillStyle = "#3a1720"; g.fill();
  if (open > 0.25) ell(g, x, y + h * 0.45, w * 0.6 * s, h * 0.35, "#c9566a");
  g.lineWidth = 3 * s; g.strokeStyle = lip; g.stroke();
}
function drawSocrates(g, x, y, s, st) {
  const skin = "#e7b38d", skinD = "#c98f6c", hair = "#ece9e4", hairD = "#cfcac2";
  // toga and shoulders
  g.beginPath(); g.moveTo(x - 260 * s, y + 520 * s); g.bezierCurveTo(x - 250 * s, y + 300 * s, x - 150 * s, y + 250 * s, x, y + 245 * s);
  g.bezierCurveTo(x + 150 * s, y + 250 * s, x + 250 * s, y + 300 * s, x + 260 * s, y + 520 * s); g.closePath(); g.fillStyle = "#f2ece0"; g.fill();
  g.beginPath(); g.moveTo(x - 200 * s, y + 520 * s); g.bezierCurveTo(x - 80 * s, y + 380 * s, x + 60 * s, y + 300 * s, x + 170 * s, y + 270 * s);
  g.lineTo(x + 215 * s, y + 300 * s); g.bezierCurveTo(x + 90 * s, y + 350 * s, x - 20 * s, y + 430 * s, x - 110 * s, y + 520 * s); g.closePath(); g.fillStyle = "#d9cfbd"; g.fill();
  g.fillStyle = skinD; g.fillRect(x - 55 * s, y + 140 * s, 110 * s, 120 * s);           // neck
  ell(g, x - 140 * s, y + 10 * s, 26 * s, 40 * s, skinD); ell(g, x + 140 * s, y + 10 * s, 26 * s, 40 * s, skinD);   // ears
  ell(g, x, y - 10 * s, 145 * s, 175 * s, skin);                                     // head
  ell(g, x, y - 120 * s, 110 * s, 60 * s, "rgba(255,255,255,.18)");                // shine on the bald crown
  for (const d of [-1, 1]) for (let i = 0; i < 4; i++) ell(g, x + d * (128 - i * 4) * s, y - (40 - i * 26) * s, 26 * s, 24 * s, i % 2 ? hairD : hair);   // side hair
  eyes(g, x, y - 20 * s, s, 52, st.blink, st.look, hair, 62, 0.12);
  ell(g, x, y + 40 * s, 40 * s, 30 * s, skinD); ell(g, x, y + 32 * s, 34 * s, 28 * s, "#ef9f80");   // the famous snub nose
  // beard: a cloud of curls around the mouth and chin
  const curls = [[-118, 70], [-100, 120], [-70, 160], [-30, 185], [10, 190], [50, 178], [85, 150], [112, 110], [125, 66], [-60, 205], [0, 225], [60, 210], [-100, 165], [100, 170], [-25, 235], [30, 232]];
  for (const [cx, cy] of curls) ell(g, x + cx * s, y + cy * s + 10 * s, 38 * s, 36 * s, hairD);
  for (const [cx, cy] of curls) ell(g, x + cx * s - 4 * s, y + cy * s + 4 * s, 32 * s, 30 * s, hair);
  ell(g, x - 45 * s, y + 92 * s, 50 * s, 18 * s, hair, -0.15); ell(g, x + 45 * s, y + 92 * s, 50 * s, 18 * s, hair, 0.15);   // moustache
  mouthShape(g, x, y + 118 * s, s, st.mouth, 30, "#b77b62");
}
function drawPerson(g, x, y, s, st) {
  const skin = "#b9825c", skinD = "#9c6a49", hair = "#1d1621";
  g.beginPath(); g.moveTo(x - 250 * s, y + 520 * s); g.bezierCurveTo(x - 245 * s, y + 310 * s, x - 150 * s, y + 245 * s, x, y + 240 * s);
  g.bezierCurveTo(x + 150 * s, y + 245 * s, x + 245 * s, y + 310 * s, x + 250 * s, y + 520 * s); g.closePath(); g.fillStyle = "#2f7d86"; g.fill();   // hoodie
  g.beginPath(); g.moveTo(x - 110 * s, y + 255 * s); g.quadraticCurveTo(x, y + 360 * s, x + 110 * s, y + 255 * s); g.lineWidth = 22 * s; g.strokeStyle = "#276970"; g.stroke();
  g.fillStyle = "#f1e9dc"; g.fillRect(x - 32 * s, y + 330 * s, 8 * s, 90 * s); g.fillRect(x + 24 * s, y + 330 * s, 8 * s, 90 * s);   // hoodie strings
  g.fillStyle = skinD; g.fillRect(x - 50 * s, y + 130 * s, 100 * s, 125 * s);
  ell(g, x - 132 * s, y + 10 * s, 24 * s, 36 * s, skinD); ell(g, x + 132 * s, y + 10 * s, 24 * s, 36 * s, skinD);
  ell(g, x, y - 5 * s, 135 * s, 165 * s, skin);
  g.beginPath(); g.ellipse(x, y - 70 * s, 145 * s, 120 * s, 0, Math.PI * 1.02, Math.PI * 1.98); g.lineTo(x + 140 * s, y - 40 * s);
  g.quadraticCurveTo(x + 40 * s, y - 120 * s, x - 60 * s, y - 95 * s); g.quadraticCurveTo(x - 120 * s, y - 80 * s, x - 140 * s, y - 40 * s); g.closePath(); g.fillStyle = hair; g.fill();   // hair
  eyes(g, x, y - 5 * s, s, 50, st.blink, st.look, hair, 56, -0.06);
  g.beginPath(); g.moveTo(x - 4 * s, y + 10 * s); g.quadraticCurveTo(x - 22 * s, y + 55 * s, x + 6 * s, y + 62 * s); g.lineWidth = 6 * s; g.strokeStyle = skinD; g.stroke();   // nose
  mouthShape(g, x, y + 100 * s, s, st.mouth, 32, "#8e5540");
}
function drawZarathustra(g, x, y, s, st) {
  const skin = "#d39a72", skinD = "#b07a55", hair = "#3a2a22", hairL = "#53402f";
  g.beginPath(); g.moveTo(x - 265 * s, y + 520 * s); g.bezierCurveTo(x - 255 * s, y + 290 * s, x - 150 * s, y + 235 * s, x, y + 230 * s);
  g.bezierCurveTo(x + 150 * s, y + 235 * s, x + 255 * s, y + 290 * s, x + 265 * s, y + 520 * s); g.closePath(); g.fillStyle = "#6b4a2e"; g.fill();   // cloak
  g.beginPath(); g.moveTo(x - 120 * s, y + 240 * s); g.lineTo(x, y + 520 * s); g.lineTo(x + 120 * s, y + 240 * s); g.closePath(); g.fillStyle = "#57391f"; g.fill();
  ell(g, x - 165 * s, y + 70 * s, 70 * s, 190 * s, hair, 0.12); ell(g, x + 165 * s, y + 70 * s, 70 * s, 190 * s, hair, -0.12);   // long hair behind
  g.fillStyle = skinD; g.fillRect(x - 52 * s, y + 140 * s, 104 * s, 110 * s);
  ell(g, x, y - 10 * s, 138 * s, 172 * s, skin);
  g.beginPath(); g.ellipse(x, y - 85 * s, 150 * s, 115 * s, 0, Math.PI * 1.0, Math.PI * 2.0); g.lineTo(x + 150 * s, y - 20 * s);
  g.quadraticCurveTo(x + 70 * s, y - 110 * s, x, y - 100 * s); g.quadraticCurveTo(x - 70 * s, y - 110 * s, x - 150 * s, y - 20 * s); g.closePath(); g.fillStyle = hair; g.fill();
  ell(g, x - 55 * s, y - 150 * s, 50 * s, 22 * s, hairL, -0.3);
  eyes(g, x, y - 15 * s, s, 50, st.blink, st.look, hair, 70, -0.2);
  g.beginPath(); g.moveTo(x - 6 * s, y - 5 * s); g.lineTo(x - 20 * s, y + 55 * s); g.lineTo(x + 10 * s, y + 60 * s); g.lineWidth = 7 * s; g.strokeStyle = skinD; g.stroke();   // a straight, strong nose
  g.beginPath(); g.moveTo(x - 120 * s, y + 50 * s); g.quadraticCurveTo(x - 110 * s, y + 230 * s, x, y + 260 * s); g.quadraticCurveTo(x + 110 * s, y + 230 * s, x + 120 * s, y + 50 * s);
  g.quadraticCurveTo(x + 60 * s, y + 85 * s, x, y + 80 * s); g.quadraticCurveTo(x - 60 * s, y + 85 * s, x - 120 * s, y + 50 * s); g.closePath(); g.fillStyle = hair; g.fill();   // full dark beard
  ell(g, x - 42 * s, y + 88 * s, 46 * s, 16 * s, hair, -0.2); ell(g, x + 42 * s, y + 88 * s, 46 * s, 16 * s, hair, 0.2);
  mouthShape(g, x, y + 118 * s, s, st.mouth, 30, "#7a4a36");
}
function reelBubble(g, text, who, tailX, upto = Infinity) {   // the caption, in a speech bubble pointing at whoever speaks; words not yet said are grey
  g.font = "600 58px ui-sans-serif, system-ui, -apple-system, sans-serif";
  const lines = []; let cur = "";
  for (const w of text.split(/\s+/)) { const t = cur ? cur + " " + w : w; if (g.measureText(t).width <= 820 || !cur) cur = t; else { lines.push(cur); cur = w; } }
  if (cur) lines.push(cur);
  const lh = 76, h = lines.length * lh + 120, top = 880 - h, x = 80, w = REEL.w - 160;
  g.fillStyle = "rgba(255,255,255,.94)"; g.beginPath(); g.roundRect(x, top, w, h, 40); g.fill();
  g.beginPath(); g.moveTo(tailX - 40, top + h - 2); g.lineTo(tailX, top + h + 70); g.lineTo(tailX + 40, top + h - 2); g.fill();
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.font = "600 36px ui-sans-serif, system-ui, sans-serif"; g.fillStyle = who === "You" ? "#b0701c" : "#2f6aa8";
  g.fillText(who === "You" ? who : char.reelName || who, x + 50, top + 60);   // a cold viewer knows "Socrates"
  g.font = "600 58px ui-sans-serif, system-ui, -apple-system, sans-serif"; const space = g.measureText(" ").width; let n = 0;
  lines.forEach((l, i) => {
    let wx = x + 50;
    for (const w of l.split(" ")) { g.fillStyle = n++ < upto ? "#17121f" : "#a9a4b8"; g.fillText(w, wx, top + 125 + i * lh); wx += g.measureText(w).width + space; }
  });
}
function stretch(x, rate, sr) {              // faster speech, same pitch (WSOLA: overlapping pieces, each placed where it fits)
  if (rate === 1) return x;
  const N = Math.round(sr * 0.03) & ~1, hopS = N / 2, hopA = hopS * rate, tol = Math.round(sr * 0.008);
  const win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const len = Math.ceil(x.length / rate) + N, out = new Float32Array(len), norm = new Float32Array(len);
  let prev = 0;
  for (let k = 0; ; k++) {
    const target = Math.round(k * hopA); if (target + N + tol >= x.length || k * hopS + N > len) break;
    let best = target;
    if (k) {
      const nat = prev + hopS; let bc = -Infinity;
      for (let d = -tol; d <= tol; d += 2) {
        const p = target + d; if (p < 0) continue; let c = 0;
        for (let i = 0; i < hopS; i += 4) c += x[p + i] * x[nat + i];
        if (c > bc) { bc = c; best = p; }
      }
    }
    const o = k * hopS;
    for (let i = 0; i < N; i++) { out[o + i] += x[best + i] * win[i]; norm[o + i] += win[i]; }
    prev = best;
  }
  let end = len; while (end > 0 && norm[end - 1] < 1e-3) end--;
  for (let i = 0; i < end; i++) if (norm[i] > 1e-3) out[i] /= norm[i];
  return out.subarray(0, end);
}
const MOUTH = { drawSocrates: [118, 30, "#b77b62"], drawZarathustra: [118, 30, "#7a4a36"], drawPerson: [100, 32, "#8e5540"] };
async function reelVideo() {
  const SR = 48000, FPS = 30, say = (t) => { $("reel-status").textContent = t; };
  $("reel-make").disabled = true;
  const title = $("reel-title").value.trim(), edits = [...$("reel-lines").querySelectorAll("textarea")].map((t) => t.value.trim());
  const aiVoice = $("reel-ai-voice").checked, ctx = new OfflineAudioContext(1, 1, SR);
  // 1. the sound: each line's audio, pauses cut, sped up, on one timeline with a title and a gap between speakers
  const segs = []; let t = 0.3, story = reelMode() === "story";   // the voice from the first second; the title sits on top meanwhile
  const add = async (who, text, blob) => {
    if (!blob || !blob.size) return;
    const buf = trimPauses(ctx, await ctx.decodeAudioData(await blob.arrayBuffer()));
    const pcm = stretch(buf.getChannelData(0), REEL.speed, SR);
    segs.push({ who, text, pcm, start: t, end: t + pcm.length / SR, chunks: reelChunks(text) });
    t += pcm.length / SR + REEL.gap;
  };
  try {
    if (story) {                                   // the script: both sides read aloud; an edited line the voice won't read falls back to the script's
      const boxes = [...$("reel-lines").querySelectorAll("textarea")];
      for (const [i, box] of boxes.entries()) {
        say(`Getting the audio… ${i + 1} of ${boxes.length}`);
        const me = box.dataset.who === "me", text = box.value.trim() || box.dataset.orig;
        let blob; try { blob = await fullAudio(text, me); } catch (e) { blob = await fullAudio(box.dataset.orig, me); }
        await add(me ? "You" : NAME, text, blob);
      }
    } else for (const [i, turn] of reel.entries()) {
      say(`Getting the audio… ${i + 1} of ${reel.length}`);
      const mine = edits[i] || turn.me.tidy || turn.me.text;
      let me = aiVoice ? null : turn.me.blob;
      if (!me) {                                   // typed, or they chose the AI voice: the second voice reads it, tidied
        try { me = await fullAudio(mine, true); } catch (e) { me = await fullAudio(turn.me.tidy || turn.me.text, true); }
      }
      await add("You", mine, me);
      await add(NAME, turn.ai.text, turn.ai.blob || await fullAudio(turn.ai.text, false));
    }
  } catch (e) { say(`The audio couldn't be gathered (${e.message}).`); $("reel-make").disabled = false; return; }
  const total = t - REEL.gap + 0.6, audio = new Float32Array(Math.ceil(total * SR));
  for (const s of segs) audio.set(s.pcm, Math.round(s.start * SR));
  // the mouth: the voice's loudness at each frame, scaled to each speaker's own range
  const frames = Math.ceil(total * FPS), env = new Float32Array(frames), half = Math.round(SR / FPS);
  for (let f = 0; f < frames; f++) {
    const c = Math.round((f / FPS) * SR); let e = 0, n = 0;
    for (let k = Math.max(0, c - half); k < Math.min(audio.length, c + half); k += 2) { e += audio[k] * audio[k]; n++; }
    env[f] = n ? Math.sqrt(e / n) : 0;
  }
  for (const s of segs) {
    const a = Math.floor(s.start * FPS), b = Math.ceil(s.end * FPS), v = [...env.slice(a, b)].sort((x, y) => x - y);
    s.peak = v[Math.floor(v.length * 0.9)] || 1; s.a = a; s.b = b;
  }
  // 2. the pictures, drawn ahead: background, each figure lit (eyes open and shut) and dimmed
  const W = REEL.w, H = REEL.h, LEFT = 285, RIGHT = 800, FY = 1230, brand = `Ayigora · ${NAME}`;
  const fig = { You: drawPerson, [NAME]: char.id === "zarathustra" ? drawZarathustra : drawSocrates };
  const place = { [NAME]: [LEFT, 1], You: [RIGHT, -1] }, layer = () => { const c = document.createElement("canvas"); c.width = W; c.height = H; return c; };
  const bg = reelBackground(), art = {};
  for (const who of [NAME, "You"]) {
    const [x, look] = place[who], [open, shut, dim] = [layer(), layer(), layer()];
    const glow = open.getContext("2d"), rg = glow.createRadialGradient(x, FY + 20, 0, x, FY + 20, 460);
    rg.addColorStop(0, "rgba(255,220,160,.28)"); rg.addColorStop(1, "rgba(255,220,160,0)");
    for (const [c, blink, lit] of [[open, 0, 1], [shut, 1, 1], [dim, 0, 0]]) {
      const g2 = c.getContext("2d");
      if (lit) { g2.fillStyle = rg; g2.fillRect(x - 470, FY - 450, 940, 940); }
      fig[who](g2, x, FY, 1, { mouth: 0, blink, look });
      if (!lit) { g2.globalCompositeOperation = "source-atop"; g2.fillStyle = "rgba(7,6,15,.58)"; g2.fillRect(0, 0, W, H); }
    }
    art[who] = { open, shut, dim, x, mouth: MOUTH[fig[who].name] };
  }
  const canvas = $("reel-canvas"), g = canvas.getContext("2d"); canvas.hidden = false;
  const st = []; let mouth = 0;                   // what each frame shows, worked out first; frames that match share one picture
  for (let f = 0; f < frames; f++) {
    const now = f / FPS, s = segs.find((x) => now >= x.start && now < x.end);
    const level = s ? Math.max(0, Math.min(1, (env[f] / s.peak) * 1.1 - 0.12)) : 0;
    mouth += (level - mouth) * (level > mouth ? 0.7 : 0.4);
    const m = mouth > 0.06 ? Math.round(mouth * 20) / 20 : 0, blink = s && f % 110 < 4 ? 1 : 0;
    const cap = s || segs.find((x) => now >= x.end && now < x.end + REEL.gap);   // the bubble stays through the gap
    let k = -1, upto = Infinity;
    if (cap) {
      const frac = Math.min(0.999, (now - cap.start) / (cap.end - cap.start));
      const lens = cap.chunks.map((c) => c.length), sum = lens.reduce((x, y) => x + y, 0); let acc = 0; k = 0;
      while (k < lens.length - 1 && (acc + lens[k]) / sum <= frac) acc += lens[k++];
      if (s) upto = Math.ceil(((frac * sum - acc) / lens[k]) * cap.chunks[k].split(" ").length);   // words said so far, by time
    }
    const t = !!title && now < REEL.title;
    const z = s ? 1 + Math.round(REEL.zoom * Math.min(1, (now - s.start) / Math.max(1, s.end - s.start)) * 400) / 400 : 1;   // a slow push-in on the speaker
    st.push({ s, cap, k, upto, m, blink, t, z, key: `${s ? s.who : ""}|${m}|${blink}|${segs.indexOf(cap)}|${k}|${upto}|${t}|${z}` });
  }
  function draw(f) {                               // frame f, from the timeline alone: the same on any device
    const x = st[f], speaking = x.s ? x.s.who : null;
    g.save();
    if (x.z !== 1) { const cx = art[speaking].x, cy = FY - 250; g.translate(cx, cy); g.scale(x.z, x.z); g.translate(-cx, -cy); }
    g.drawImage(bg, 0, 0);
    for (const who of [NAME, "You"]) {
      const a = art[who];
      if (who !== speaking) { g.drawImage(a.dim, 0, 0); continue; }
      g.drawImage(x.blink ? a.shut : a.open, 0, 0);
      if (x.m) mouthShape(g, a.x, FY + a.mouth[0], 1, x.m, a.mouth[1], a.mouth[2]);
    }
    g.restore();
    if (x.t) reelText(g, title, 250, 64, 700, "#faf8ff", W - 160);
    if (x.cap) reelBubble(g, x.cap.chunks[x.k], x.cap.who, x.cap.who === "You" ? RIGHT : LEFT, x.upto);
    g.font = "500 36px ui-sans-serif, system-ui, sans-serif"; g.fillStyle = "#aaa5c8"; g.textAlign = "center";
    g.fillText(brand, W / 2, H - 70);
    if (story) g.fillText("Extracted from a real chat", W / 2, 110);
  }
  draw.key = (f) => st[f].key;
  const mm = (x) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}`;
  let file;
  try { file = await reelEncode(draw, frames, FPS, audio, SR, (f) => say(`Making the video… ${Math.round((100 * f) / frames)}%`)); }
  catch (e) { file = null; }
  if (!file) file = await reelRecord(draw, frames, FPS, audio, SR, (f) => say(`Recording… ${mm(f / FPS)} of ${mm(total)}. Keep this screen open.`));
  if (!file) { say("This browser can't make videos; you can download the clips instead."); $("reel-make").disabled = false; return; }
  const a = document.createElement("a"); a.href = URL.createObjectURL(file.blob); a.download = `${char.id}-reel.${file.ext}`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  say(file.ext === "mp4" ? "Done: the video is in your downloads." : "Done: the video is in your downloads (WebM: this browser can't make MP4).");
  $("reel-make").disabled = false;
}
// Frame by frame, faster than real time, exactly in step (WebCodecs, put in an MP4 by mp4-muxer). null if the browser can't.
async function reelEncode(draw, frames, fps, audio, sr, progress) {
  if (!window.VideoEncoder || !window.AudioEncoder || !window.Mp4Muxer) return null;
  const W = REEL.w, H = REEL.h;
  let vcfg = null;
  for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42e028"]) {
    for (const hw of ["prefer-hardware", "no-preference"]) {     // the computer's video chip, where there is one
      const c = { codec, width: W, height: H, bitrate: 6000000, framerate: fps, hardwareAcceleration: hw };
      if ((await VideoEncoder.isConfigSupported(c).catch(() => ({})))?.supported) { vcfg = c; break; }
    }
    if (vcfg) break;
  }
  let acfg = null, acodec = null;
  for (const [codec, name] of [["mp4a.40.2", "aac"], ["opus", "opus"]]) {
    const c = { codec, sampleRate: sr, numberOfChannels: 1, bitrate: 128000 };
    if ((await AudioEncoder.isConfigSupported(c)).supported) { acfg = c; acodec = name; break; }
  }
  if (!vcfg || !acfg) return null;
  const muxer = new Mp4Muxer.Muxer({ target: new Mp4Muxer.ArrayBufferTarget(), fastStart: "in-memory",
    video: { codec: "avc", width: W, height: H }, audio: { codec: acodec, sampleRate: sr, numberOfChannels: 1 } });
  let failed = null;
  const ve = new VideoEncoder({ output: (c, m) => muxer.addVideoChunk(c, m), error: (e) => { failed = e; } });
  const ae = new AudioEncoder({ output: (c, m) => muxer.addAudioChunk(c, m), error: (e) => { failed = e; } });
  ve.configure(vcfg); ae.configure(acfg);
  for (let i = 0; i < audio.length; i += 4800) {
    const part = audio.slice(i, i + 4800);
    const d = new AudioData({ format: "f32-planar", sampleRate: sr, numberOfFrames: part.length, numberOfChannels: 1, timestamp: Math.round((i / sr) * 1e6), data: part });
    ae.encode(d); d.close();
  }
  // Yields through a message, not a timer: a timer slows to a crawl when the tab is in the background.
  const ch = new MessageChannel(), pause = () => new Promise((r) => { ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });
  const roomy = () => new Promise((r) => ("ondequeue" in ve ? ve.addEventListener("dequeue", r, { once: true }) : pause().then(r)));
  const canvas = $("reel-canvas"); let begin = 0, lastKey = -Infinity, n = 0;
  for (let f = 1; f <= frames; f++) {
    if (failed) throw failed;
    if (f < frames && f - begin < fps / 2 && draw.key(f) === draw.key(begin)) continue;   // nothing changed: the picture lasts longer (up to half a second, which every player and upload site reads right)
    draw(begin);
    const vf = new VideoFrame(canvas, { timestamp: Math.round((begin * 1e6) / fps), duration: Math.round(((f - begin) * 1e6) / fps) });
    const key = begin - lastKey >= fps * 2; if (key) lastKey = begin;
    ve.encode(vf, { keyFrame: key }); vf.close(); begin = f;
    while (ve.encodeQueueSize > 4) await roomy();
    if (++n % 10 === 0) { progress(f); await pause(); }
  }
  await ve.flush(); await ae.flush(); if (failed) throw failed;
  muxer.finalize(); ve.close(); ae.close();
  return { blob: new Blob([muxer.target.buffer], { type: "video/mp4" }), ext: "mp4" };
}
// Older browsers: play the finished sound and record the canvas as it goes, drawing each frame for the sound's time.
async function reelRecord(draw, frames, fps, audio, sr, progress) {
  const types = ["video/mp4;codecs=avc1.42E01E,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm"];
  const type = window.MediaRecorder && types.find((t) => MediaRecorder.isTypeSupported(t));
  if (!type || !HTMLCanvasElement.prototype.captureStream) return null;
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: sr }), buf = ctx.createBuffer(1, audio.length, sr);
  buf.copyToChannel(audio, 0);
  const src = ctx.createBufferSource(), dest = ctx.createMediaStreamDestination(); src.buffer = buf; src.connect(dest);
  const stream = new MediaStream([...$("reel-canvas").captureStream(fps).getVideoTracks(), ...dest.stream.getAudioTracks()]);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 6000000 }), parts = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const done = new Promise((r) => { rec.onstop = r; });
  await ctx.resume(); rec.start(1000); const t0 = ctx.currentTime + 0.05; src.start(t0);
  await new Promise((res) => {
    (function tick() {
      const f = Math.floor((ctx.currentTime - t0) * fps);
      if (f >= frames) return res();
      if (f >= 0) { draw(f); progress(f); }
      requestAnimationFrame(tick);
    })();
  });
  rec.stop(); await done; ctx.close();
  return { blob: new Blob(parts, { type: type.split(";")[0] }), ext: type.startsWith("video/mp4") ? "mp4" : "webm" };
}

function download(name, text, type = "text/markdown") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- wiring
$("retry").onclick = () => location.reload();
$("badge").onclick = () => show("proof", $("proof").hidden);
document.querySelectorAll("[data-close]").forEach((b) => { b.onclick = () => show(b.dataset.close, false); });
$("no-memory").onclick = () => start(false);
$("exp-go").onclick = expGo;
$("exp-create-instead").onclick = () => { me = unfound; unfound = null; $("exp-error").textContent = ""; notebookReady(); };
$("exp-view").onclick = viewExperience;
$("exp-share").onchange = setShare;
$("exp-delete-all").onclick = deleteAll;
$("start").onclick = () => start(true);
$("say").onsubmit = say;
$("input").onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("say").requestSubmit(); } };
// The chat leaves room under the last message for the dock, whatever its height (dictation, wrapped links, keyboard).
if (window.ResizeObserver) new ResizeObserver(() => {
  document.documentElement.style.setProperty("--dock-h", document.querySelector(".dock").offsetHeight + "px");
}).observe(document.querySelector(".dock"));
function grow() { const t = $("input"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, window.innerHeight * 0.4) + "px"; }
$("input").oninput = grow;
// The keyboard opening shrinks the screen: keep the latest message in view (unless they scrolled up to read).
if (window.visualViewport) visualViewport.addEventListener("resize", () => { if (stick) toBottom(); });
buildChooser(); pickChar(char.id);
if (TEST) { show("test-banner"); show("share-open"); show("test-note"); }
$("share-open").onclick = shareConversation;
$("share-send").onclick = shareConfirmed;
$("share-cancel").onclick = () => $("share").close();
$("sum").onclick = sumUp;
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
// Saves the conversation on the person's own device (the browser's print dialog: "Save as PDF"). Nothing is sent anywhere.
$("reel").onclick = () => reelOpen();
$("reel-make").onclick = () => reelVideo().catch((e) => { $("reel-status").textContent = `The video couldn't be made (${e.message}).`; $("reel-make").disabled = false; });
$("reel-zip").onclick = () => reelKit().catch((e) => notice(`The clips couldn't be made (${e.message}).`));
$("reel-cancel").onclick = () => $("reel-dlg").close();
for (const r of document.querySelectorAll('input[name="reel-mode"]')) r.onchange = () => reelShow();
$("save-pdf").onclick = () => {
  const t = document.title; document.title = `Ayigora ${NAME} conversation ${new Date().toLocaleDateString("en-CA")}`;
  window.print(); document.title = t;
};
$("page-download").onclick = () => download(`${char.id}-page-${new Date().toLocaleDateString("en-CA")}.md`, pageText);
$("ph-send").onclick = keepTraining;
$("ph-skip").onclick = () => { show("ph-box", false); };
$("again").onclick = () => { channel = null; show("ended", false); show("exp-ready", !!me); show("exp-view", !!me); show("exp-delete-all", !!me); show("setup"); $("ph-send").disabled = false; };
window.addEventListener("beforeunload", (e) => { if (!$("chat").hidden) e.preventDefault(); });
verify();
