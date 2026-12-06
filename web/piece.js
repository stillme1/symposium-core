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
  if (dialogue) {
    const h = document.createElement("h1");
    h.textContent = kind === "argued" ? `A conversation with ${name}, my side at its best` : `A conversation with ${name}`;
    box.append(h);
  }
  for (const block of String(text).split(/\n\s*\n/)) {
    const b = block.trim();
    if (!b) continue;
    let el;
    if (/^(\*|---|\* \* \*)$/.test(b)) el = document.createElement("hr");
    else if (/^# /.test(b) && !dialogue) { el = document.createElement("h1"); el.textContent = b.slice(2).trim(); }
    else if (/^## /.test(b)) { el = document.createElement("h2"); el.textContent = b.slice(3).trim(); }
    else if (dialogue && /^(Me|AI): /.test(b)) {
      el = document.createElement("p"); el.className = b.startsWith("Me") ? "turn me" : "turn ai";
      const who = document.createElement("b"); who.textContent = b.startsWith("Me") ? "Me" : name; el.append(who, " ");
      inline(el, b.slice(b.indexOf(":") + 2));
    } else { el = document.createElement("p"); inline(el, b); }
    box.append(el);
  }
};
