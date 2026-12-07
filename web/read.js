// read.html#<id>: a published piece, fetched from where the server keeps it (config.pieces, or the server itself),
// with where it came from (the piece it was built on) and what was built on it. read.html alone: Discover, the
// listed pieces, most built on first, and the ones saved in this browser.
(async () => {
  const C = window.MIDWIFE_CONFIG, $ = (id) => document.getElementById(id);
  const ID = /^[A-Za-z0-9_-]{22}$/, box = $("piece");
  const url = (id) => (C.pieces ? `${C.pieces}${id}.json` : `${C.apiBase}/api/piece/${id}`);
  const indexUrl = C.pieces ? `${C.pieces}index.json` : `${C.apiBase}/api/pieces`;
  const store = (k, v) => { try { if (v === undefined) return JSON.parse(localStorage.getItem(k) || "null"); localStorage.setItem(k, JSON.stringify(v)); } catch (e) { return null; } return v; };
  const KINDS = { dialogue: "Dialogue", argued: "Dialogue", story: "Short story", essay: "Essay" };
  const titleOf = (rec) => {               // as the host works it out (relay storage._title)
    const t = rec.text || "", h = t.match(/^#+\s*(.+)$/m), me = t.match(/^Me:\s*(.+)$/m);
    return ((h && h[1]) || (me && me[1]) || "A shared conversation").trim().slice(0, 80);
  };
  const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids); return e; };
  function row(p) {          // one line of a list: title, then kind · pen name · builds
    const meta = [KINDS[p.kind] || "Piece", p.pen, p.builds ? `built on ${p.builds} time${p.builds === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
    return el("li", null, el("a", { href: `read#${p.id}`, textContent: p.title || "Untitled" }), el("span", { className: "small", textContent: meta }));
  }
  const fail = (t) => { box.replaceChildren(el("p", { className: "small", textContent: t })); };
  window.addEventListener("hashchange", () => location.reload());
  const id = location.hash.slice(1);
  const saved = store("ayigora-saved") || [];

  if (!id) {                                         // Discover
    document.title = "Discover · Ayigora"; box.hidden = true; $("discover").hidden = false;
    if (saved.length) { $("saved-box").hidden = false; $("saved").replaceChildren(...saved.map(row)); }
    try {
      const r = await fetch(indexUrl, { cache: "no-cache" });
      const rows = r.ok ? (await r.json()).pieces || [] : r.status === 404 || r.status === 403 ? [] : null;
      if (!rows) throw new Error();
      $("disc").replaceChildren(...(rows.length ? rows.map(row) : [el("li", { className: "small", textContent: "Nothing listed yet." })]));
    } catch (e) { $("disc").replaceChildren(el("li", { className: "small", textContent: "Couldn't load the list. Try again in a minute." })); }
    return;
  }
  if (!ID.test(id)) return fail("This link isn't complete.");
  let rec;
  try {
    const r = await fetch(url(id), { cache: "no-cache" });
    if (!r.ok) return fail(r.status === 404 || r.status === 403 ? "This was taken down, or the link is wrong." : "Couldn't load it. Try again in a minute.");
    rec = await r.json();
  } catch (e) { return fail("Couldn't load it. Try again in a minute."); }
  const ch = C.characters.find((c) => c.id === rec.character) || C.characters[0];
  document.body.dataset.char = ch.id;
  drawPiece(box, rec.text, rec.kind, ch.name);
  if (rec.audio && C.pieces) {                        // an essay read aloud, kept beside its text
    const a = el("audio", { controls: true, preload: "none", src: `${C.pieces}${id}.mp3`, className: "piece-audio" });
    const h = box.querySelector("h1"); if (h) h.after(a); else box.prepend(a);
  }
  const title = titleOf(rec);
  document.title = `${title} · Ayigora`;
  const what = { dialogue: "A conversation", argued: "A conversation", story: "A short story", essay: "An essay" }[rec.kind] || "A piece";
  $("piece-from").textContent = `${what === "A conversation" ? "Shared" : what + ", written"} from a conversation on Ayigora${rec.pen ? ` by ${rec.pen}` : ""}.${rec.kind === "story" || rec.kind === "essay" ? " Names and other personal details were replaced." : ""}`;
  $("piece-about").textContent = `${ch.name} is an AI that asks why you believe what you believe. No flattery, no answers handed over. Argue with this piece, and publish what comes of it as a piece of your own.`;
  $("piece-from").hidden = false; $("piece-end").hidden = false;
  $("piece-talk").href = `./?c=${encodeURIComponent(ch.id)}&from=${id}`;
  $("piece-talk").textContent = `Argue with this`;

  if (rec.parent && ID.test(rec.parent)) {           // where it came from
    const p = $("piece-parent"); p.hidden = false; p.textContent = "Built on ";
    try {
      const r = await fetch(url(rec.parent), { cache: "no-cache" });
      if (!r.ok) throw new Error();
      p.append(el("a", { href: `read#${rec.parent}`, textContent: titleOf(await r.json()) }));
    } catch (e) { p.textContent = "Built on a piece that was taken down."; }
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

  const mine = store("ayigora-published") || {};
  if (mine[id]) {
    $("piece-own").hidden = false;
    let listed = !!rec.listed;
    const lb = $("piece-list");
    if (rec.kind === "argued" || rec.kind === "dialogue") { lb.nextSibling.remove(); lb.remove(); }   // a dialogue is link-only
    const drawList = () => { lb.textContent = listed ? "Remove from Discover" : "List in Discover"; };
    drawList();
    const post = async (path, body) => {
      const r = await fetch(`${C.apiBase}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, token: mine[id].token, ...body }) });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
    };
    const asleep = (e, what) => {
      if (C.wakeUrl) fetch(C.wakeUrl, { method: "POST" }).catch(() => {});      // it sleeps when idle
      alert(`Couldn't ${what} (${e.message}). The server may be asleep: it's waking now, so try again in a minute or two.`);
    };
    lb.onclick = async () => {
      let pen = store("ayigora-pen") || "";
      if (!listed) { pen = prompt("Pen name to list it under (shown with the piece):", pen || ""); if (pen === null) return; store("ayigora-pen", pen.trim()); }
      try { await post("/api/piece-meta", { listed: !listed, pen: pen.trim() }); listed = !listed; drawList(); }
      catch (e) { asleep(e, "change it"); }
    };
    $("piece-down").onclick = async () => {
      if (!confirm("Take this down? The link will stop working for everyone.")) return;
      try {
        await post("/api/piece-delete", {});
        delete mine[id]; store("ayigora-published", mine);
        fail("Taken down."); $("piece-own").hidden = true; $("piece-from").hidden = true; $("piece-end").hidden = true; $("kids-box").hidden = true;
      } catch (e) { asleep(e, "take it down"); }
    };
  }
})();
