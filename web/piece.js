// A shared piece (dialogue, best-argument dialogue, story or essay), drawn as page elements: never as HTML, so text in
// it can't run or style anything. Used by the Share dialog and by read.html.
window.drawPiece = function (box, text, kind, name) {
  box.replaceChildren();
  const inline = (el, s) => {            // *emphasis*; ** and stray markup are dropped
    s.replace(/\*\*/g, "").split(/\*([^*\n]+)\*/).forEach((part, i) => {
      if (!part) return;
      if (i % 2) { const em = document.createElement("em"); em.textContent = part; el.append(em); return; }
      part.split("\n").forEach((line, j) => { if (j) el.append(document.createElement("br")); el.append(line); });
    });
  };
  const dialogue = kind === "dialogue" || kind === "argued";
  box.classList.toggle("dialogue", dialogue);   // laid out as a conversation: the character on the left, you on the right
  const head = String(text).match(/^# (.+)$/m);   // a dialogue's generated title, else who it was with
  if (dialogue) {
    const h = document.createElement("h1");
    h.textContent = head ? head[1].trim() : `A conversation with ${name}`;
    box.append(h);
  }
  for (const block of String(text).split(/\n\s*\n/)) {
    const b = block.trim();
    if (!b) continue;
    let el;
    if (/^(\*|---|\* \* \*)$/.test(b)) el = document.createElement("hr");
    else if (/^# /.test(b) && dialogue) continue;
    else if (/^# /.test(b)) { el = document.createElement("h1"); el.textContent = b.slice(2).trim(); }
    else if (/^## /.test(b)) { el = document.createElement("h2"); el.textContent = b.slice(3).trim(); }
    else if (dialogue && /^(Me|AI): /.test(b)) {
      el = document.createElement("p"); el.className = b.startsWith("Me") ? "turn me" : "turn ai";
      const who = document.createElement("b"); who.textContent = b.startsWith("Me") ? "Me" : name; el.append(who, " ");
      inline(el, b.slice(b.indexOf(":") + 2));
    } else { el = document.createElement("p"); inline(el, b); }
    box.append(el);
  }
};

// The pieces listed in Discover, as cards: shared by Discover (read.html) and the landing's "From Discover".
window.Pieces = (() => {
  const C = window.MIDWIFE_CONFIG;
  const KINDS = { dialogue: "Dialogue", argued: "Dialogue", story: "Short story", essay: "Reflection" };
  const url = (id) => (C.pieces ? `${C.pieces}${id}.json` : `${C.apiBase}/api/piece/${id}`);
  const indexUrl = C.pieces ? `${C.pieces}index.json` : `${C.apiBase}/api/pieces`;
  const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props || {}); e.append(...kids); return e; };
  const words = (t) => (String(t).match(/\S+/g) || []).length;
  const minutes = (t) => Math.max(1, Math.round(words(t) / 230));
  function excerpt(text) {          // the first lines of prose: no title, no speaker labels, no markup
    for (const b of String(text).split(/\n\s*\n/)) {
      const s = b.trim().replace(/^(Me|AI):\s*/, "").replace(/\*+/g, "");
      if (!s || /^#/.test(s) || /^(---|\* \* \*)$/.test(s)) continue;
      return s.length > 240 ? s.slice(0, 240).replace(/\s+\S*$/, "") + "…" : s;
    }
    return "";
  }
  async function index() {          // null when it couldn't be loaded
    try {
      const r = await fetch(indexUrl, { cache: "no-cache" });
      if (r.ok) return (await r.json()).pieces || [];
      return r.status === 404 || r.status === 403 ? [] : null;
    } catch (e) { return null; }
  }
  async function get(id) { try { const r = await fetch(url(id), { cache: "no-cache" }); return r.ok ? await r.json() : null; } catch (e) { return null; } }
  function card(p, rec, lead) {     // p: an index row; rec: the piece itself, when fetched (for its first lines)
    const meta = [p.pen ? `by ${p.pen}` : "", rec ? `${minutes(rec.text)} min read` : "", p.builds ? `built on ${p.builds} time${p.builds === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
    const a = el("a", { className: "pcard" + (lead ? " lead" : ""), href: `read#${p.id}` },
      el("span", { className: "k", textContent: KINDS[p.kind] || "Piece" }),
      el("h3", { textContent: p.title || "Untitled" }));
    // The card's passage: the one the piece's writer (or the model, from the piece's own words) chose, else its first
    // lines; always trailing off, so it reads as the middle of something, not a summary.
    let ex = p.hook || (rec ? excerpt(rec.text) : "");
    if (ex && !/…$/.test(ex)) ex += " …";
    if (ex) a.append(el("p", { textContent: ex }));
    a.append(el("span", { className: "m", textContent: meta }));
    return a;
  }
  // Draws up to `max` cards into `box`, the first one large when `lead`; resolves to how many were drawn.
  async function draw(box, rows, { max = 12, lead = true } = {}) {
    rows = rows.slice(0, max);
    box.replaceChildren(...rows.map(() => el("div", { className: "pcard skel" })));
    const recs = await Promise.all(rows.map((p) => get(p.id)));
    box.replaceChildren(...rows.map((p, i) => card(p, recs[i], lead && i === 0)));
    return rows.length;
  }
  return { C, KINDS, url, index, get, card, draw, excerpt, minutes, el };
})();
