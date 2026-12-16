// read.html#<id>: a published piece, fetched from where the server keeps it (config.pieces, or the server itself),
// with where it came from (the piece it was built on) and what was built on it. read.html alone: Discover, the
// listed pieces, most built on first, and the ones saved in this browser.
(async () => {
  const P = window.Pieces, C = P.C, el = P.el, $ = (id) => document.getElementById(id);
  const ID = /^[A-Za-z0-9_-]{22}$/, box = $("piece");
  const store = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem(k) || "null"); localStorage.setItem(k, JSON.stringify(v)); } catch (e) { return null; } return v; };
  const titleOf = (rec) => {               // as the host works it out (relay storage._title)
    const t = rec.text || "", h = t.match(/^#+\s*(.+)$/m), me = t.match(/^Me:\s*(.+)$/m);
    return ((h && h[1]) || (me && me[1]) || "A shared conversation").trim().slice(0, 80);
  };
  function row(p) {          // one line of a list: title, then kind · pen name · builds
    const meta = [P.KINDS[p.kind] || "Piece", p.pen, p.builds ? `built on ${p.builds} time${p.builds === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
    return el("li", null, el("a", { href: `read#${p.id}`, textContent: p.title || "Untitled" }), el("span", { className: "small", textContent: meta }));
  }
  const invite = () => el("p", { className: "invite" }, "Every piece here began as a conversation. ", el("a", { href: "./?talk", textContent: "Start one →" }));
  const fail = (t) => { document.querySelectorAll(".piece-head, .rule-orn").forEach((e) => { e.hidden = true; }); box.replaceChildren(el("div", { className: "empty" }, el("b", { textContent: t }), el("a", { href: "read", className: "small", textContent: "Go to Discover" }))); };
  try { if (localStorage.getItem("ayigora-session")) { const a = document.querySelector(".nav-signin"); a.textContent = "Your chats"; a.href = "./"; } } catch (e) { /* storage off */ }
  window.addEventListener("hashchange", () => location.reload());
  // Where a visitor came from (?ref=ig), as on the app page (app.js REF): kept in this tab, gone from the address
  // bar, and the "open" step counted once per tab. Pieces load while the server sleeps, so it's marked counted only
  // once the server took it; otherwise the app counts it when they move on.
  const REF = (() => {
    try {
      const u = new URL(location.href), r = (u.searchParams.get("ref") || "").toLowerCase();
      if (r) { u.searchParams.delete("ref"); history.replaceState(history.state, "", u); }
      if (/^[a-z0-9_-]{1,20}$/.test(r)) sessionStorage.setItem("ref", r);
      return sessionStorage.getItem("ref") || "";
    } catch (_) { return ""; }
  })();
  const visit = (step) => {
    try { if (!REF || sessionStorage.getItem("ref-" + step)) return; } catch (_) { return; }
    fetch(C.apiBase + "/api/visit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ref: REF, step }) })
      .then((r) => { if (r.ok) sessionStorage.setItem("ref-" + step, "1"); }).catch(() => {});
  };
  const id = location.hash.slice(1);
  const saved = store("ayigora-saved") || [];

  if (!id) {                                         // Discover
    document.title = "Discover · Ayigora"; $("discover").hidden = false; $("nav-disc").setAttribute("aria-current", "page");
    if (saved.length) { $("saved-box").hidden = false; $("saved").replaceChildren(...saved.map(row)); }
    const rows = await P.index();
    if (!rows) { $("disc").replaceChildren(el("div", { className: "empty" }, el("b", { textContent: "Couldn't load the list." }), el("span", { className: "small", textContent: "Try again in a minute." }))); return; }
    if (!rows.length) { $("disc").replaceChildren(el("div", { className: "empty" }, el("b", { textContent: "Nothing listed yet." }), el("a", { href: "./?talk", className: "small", textContent: "Be the first: start a conversation" }))); return; }
    const kinds = [...new Set(rows.map((p) => P.KINDS[p.kind] || "Piece"))];
    const draw = async (k) => {
      const shown = k ? rows.filter((p) => (P.KINDS[p.kind] || "Piece") === k) : rows;
      await P.draw($("disc"), shown, { max: 30, lead: !k });
      $("disc").dataset.n = Math.min(shown.length, 3);
      $("disc-invite").replaceChildren(...(shown.length < 6 ? [invite()] : []));
    };
    if (kinds.length > 1) {                          // a filter only when there's more than one kind to choose
      $("chips").hidden = false;
      const bs = [null, ...kinds].map((k) => el("button", { textContent: k ? `${k}s` : "All", onclick: () => { bs.forEach((b) => b.setAttribute("aria-pressed", b === bs[[null, ...kinds].indexOf(k)])); draw(k); } }));
      bs[0].setAttribute("aria-pressed", "true"); $("chips").replaceChildren(...bs);
    }
    await draw(null);
    return;
  }
  $("reader").hidden = false;
  if (!ID.test(id)) return fail("This link isn't complete.");
  let rec;
  try {
    const r = await fetch(P.url(id), { cache: "no-cache" });
    if (!r.ok) return fail(r.status === 404 || r.status === 403 ? "This was taken down, or the link is wrong." : "Couldn't load it. Try again in a minute.");
    rec = await r.json();
  } catch (e) { return fail("Couldn't load it. Try again in a minute."); }
  const ch = C.characters.find((c) => c.id === rec.character) || C.characters[0];
  document.body.dataset.char = ch.id;
  drawPiece(box, rec.text, rec.kind, ch.name);
  box.classList.toggle("essay", rec.kind === "essay" || rec.kind === "story");
  const dialogue = rec.kind === "dialogue" || rec.kind === "argued";
  const h = box.querySelector("h1");                  // the title moves up, into the head of the page
  const title = titleOf(rec);
  $("piece-title").textContent = dialogue ? title : h ? h.textContent : title; if (h) h.remove();
  document.title = `${title} · Ayigora`;
  $("piece-kind").textContent = `${P.KINDS[rec.kind] || "Piece"} · ${P.minutes(rec.text)} min read`;
  $("piece-by").replaceChildren(...(rec.pen ? ["By ", el("b", { textContent: rec.pen }), " · "] : []),
    dialogue ? `A conversation with ${ch.name}` : `Written from a conversation with ${ch.name}`);
  const what = { dialogue: "A conversation", argued: "A conversation", story: "A short story", essay: "A reflection" }[rec.kind] || "A piece";
  $("piece-from").textContent = `${what === "A conversation" ? "Shared" : what + ", written"} from a conversation on Ayigora${rec.pen ? ` by ${rec.pen}` : ""}.${rec.kind === "story" || rec.kind === "essay" ? " Names and other personal details were replaced." : ""}`;
  $("piece-about").textContent = `${ch.name} is an AI that asks why you believe what you believe. No flattery, no answers handed over. Argue with this piece, and publish what comes of it as a piece of your own.`;
  if (rec.edited) $("piece-from").textContent += ` Edited by its writer on ${rec.edited}.`;
  $("piece-from").hidden = false; $("piece-end").hidden = false;
  $("piece-talk").href = `./?c=${encodeURIComponent(ch.id)}&from=${id}${REF ? `&ref=${REF}` : ""}`;
  visit("open");

  const bar = $("progress"); bar.hidden = false;      // how far through the piece
  const onScroll = () => { const r = box.getBoundingClientRect(); const p = Math.min(1, Math.max(0, -r.top / Math.max(1, r.height - innerHeight))); bar.style.width = `${p * 100}%`; };
  addEventListener("scroll", onScroll, { passive: true }); onScroll();

  if (rec.parent && ID.test(rec.parent)) {           // where it came from
    const p = $("piece-parent"); p.hidden = false; p.textContent = "Built on ";
    const par = await P.get(rec.parent);
    if (par) p.append(el("a", { href: `read#${rec.parent}`, textContent: titleOf(par) })); else p.textContent = "Built on a piece that was taken down.";
  }
  if (rec.dialogue && ID.test(rec.dialogue)) {       // the conversation it was written from, linked by its writer
    const p = $("piece-dialogue"); p.hidden = false;
    p.append(el("a", { href: `read#${rec.dialogue}`, textContent: "Read the conversation it came from" }));
  }
  const kids = rec.children || [];                   // what was built on it (the listed ones)
  if (rec.builds) {
    $("kids-box").hidden = false;
    $("kids-h").textContent = `Built on this: ${rec.builds}`;
    $("kids").replaceChildren(...(kids.length ? kids.slice().sort((a, b) => (b.builds || 0) - (a.builds || 0)).map(row)
      : [el("li", { className: "small", textContent: "None of them are listed." })]));
  }

  const isSaved = () => saved.some((s) => s.id === id);
  const drawSave = () => { $("piece-save").textContent = isSaved() ? "Saved" : "Save"; };
  $("piece-save").onclick = () => {                  // a private bookmark, in this browser only
    const i = saved.findIndex((s) => s.id === id);
    if (i >= 0) saved.splice(i, 1); else saved.unshift({ id, title, kind: rec.kind, pen: rec.pen || "", builds: rec.builds || 0 });
    store("ayigora-saved", saved); drawSave();
  };
  drawSave();
  const link = C.readBase ? `${C.readBase}${id}` : location.href;      // a page per piece, for link previews
  $("piece-copy").onclick = async () => {
    try { if (navigator.share) { await navigator.share({ url: link, title }); return; } await navigator.clipboard.writeText(link); $("piece-copy").textContent = "Link copied"; }
    catch (e) { /* cancelled */ }
  };

  // An in-page sheet, never the browser's pop-ups: resolves to the field's value (or true), or null on Cancel.
  const ask = ({ title, body = "", ok = "OK", cancel = "Cancel", danger = false, input = null }) => new Promise((done) => {
    const d = $("ask"); $("ask-title").textContent = title; $("ask-body").textContent = body;
    $("ask-field").hidden = !input; if (input) { $("ask-label").textContent = input.label; $("ask-input").value = input.value || ""; $("ask-input").maxLength = input.max || 40; }
    $("ask-ok").textContent = ok; $("ask-ok").className = "big" + (danger ? " danger" : "");
    $("ask-cancel").hidden = cancel === false; $("ask-cancel").textContent = cancel || "";
    let v = null;
    $("ask-form").onsubmit = (e) => { e.preventDefault(); v = input ? $("ask-input").value.trim() : true; d.close(); };
    $("ask-cancel").onclick = () => d.close();
    d.onclose = () => done(v);
    d.showModal(); (input ? $("ask-input") : $("ask-ok")).focus();
  });
  const mine = store("ayigora-published") || {};
  if (mine[id]) {
    $("piece-own").hidden = false;
    let listed = !!rec.listed;
    const lb = $("piece-list");
    if (dialogue) { lb.nextSibling.remove(); lb.remove(); }   // a dialogue is link-only
    const drawList = () => { lb.textContent = listed ? "Remove from Discover" : "List in Discover"; };
    drawList();
    const post = async (path, body) => {
      const r = await fetch(`${C.apiBase}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, token: mine[id].token, ...body }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    };
    const asleep = (e, what) => {
      if (C.wakeUrl) fetch(C.wakeUrl, { method: "POST" }).catch(() => {});      // it sleeps when idle
      ask({ title: `Couldn't ${what}`, body: "Ayigora may be asleep. It's waking up now: try again in a minute or two.", ok: "OK", cancel: false });
    };
    lb.onclick = async () => {
      let pen = store("ayigora-pen") || "";
      if (!listed) {
        pen = await ask({ title: "List it in Discover", body: "It's shown with the name you choose here. Leave it empty to be Anonymous.", ok: "List it", input: { label: "Pen name", value: pen } });
        if (pen === null) return; store("ayigora-pen", pen);
      }
      try { await post("/api/piece-meta", { listed: !listed, pen: pen.trim() }); listed = !listed; drawList(); }
      catch (e) { asleep(e, "change it"); }
    };
    if (!dialogue) {                                 // the passage its Discover card shows: their own words, their choice
      const plain = (t) => String(t).replace(/[*_]+/g, "").replace(/\s+/g, " ").trim();
      const hb = el("button", { className: "link", textContent: "Card passage" });
      lb.after(" · ", hb);
      hb.onclick = async () => {
        const row = ((await P.index()) || []).find((x) => x.id === id);
        const v = await ask({ title: "The passage on its Discover card", body: "Copy one to three sentences from the piece, word for word. Readers see them trailing off, with … after.", ok: "Save", input: { label: "Passage", value: (row && row.hook) || "", max: 600 } });
        if (v === null) return;
        const body = plain(rec.text.replace(/^#.*$/gm, "")), h = plain(v), n = h.split(" ").length;
        if (!body.includes(h) || n < 8 || n > 80) { ask({ title: "Not found in the piece", body: "The passage has to be 8 to 80 words copied exactly from the piece.", ok: "OK", cancel: false }); return; }
        try { await post("/api/piece-meta", { hook: h }); ask({ title: "Saved", body: listed ? "Its card in Discover shows it now." : "Its card shows it once it's listed in Discover.", ok: "OK", cancel: false }); }
        catch (e) { asleep(e, "save it"); }
      };
    }
    if (!dialogue && rec.dialogue) {                 // hand edits, only with the conversation there to compare
      $("piece-edit").hidden = false; $("piece-edit-dot").hidden = false;
      $("piece-edit").onclick = () => { $("piece-text").value = rec.text; $("piece-editor").hidden = false; $("piece-text").focus(); };
      $("piece-cancel-edit").onclick = () => { $("piece-editor").hidden = true; };
      $("piece-save-edit").onclick = async () => {
        $("piece-save-edit").disabled = true; $("piece-edit-msg").textContent = "Saving…";
        try { await post("/api/piece-edit", { text: $("piece-text").value }); location.reload(); }
        catch (e) { $("piece-edit-msg").textContent = "Couldn't save it. Try again in a moment."; $("piece-save-edit").disabled = false; }
      };
    }
    $("piece-down").onclick = async () => {
      if (!(await ask({ title: "Take this down?", body: "The link stops working for everyone. This can't be undone.", ok: "Take it down", danger: true }))) return;
      try {
        await post("/api/piece-delete", {});
        delete mine[id]; store("ayigora-published", mine);
        fail("Taken down."); $("piece-own").hidden = true; $("piece-from").hidden = true; $("piece-end").hidden = true; $("kids-box").hidden = true;
      } catch (e) { asleep(e, "take it down"); }
    };
  }

  const others = ((await P.index()) || []).filter((p) => p.id !== id);   // somewhere to go next
  if (others.length) { $("more-box").hidden = false; await P.draw($("more"), others, { max: 2, lead: false }); $("more").dataset.n = Math.min(others.length, 2); }
})();
