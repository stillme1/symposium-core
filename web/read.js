// read.html#<id>: a published piece, fetched from where the server keeps it (config.pieces, or the server itself).
(async () => {
  const C = window.MIDWIFE_CONFIG, $ = (id) => document.getElementById(id);
  const id = location.hash.slice(1), box = $("piece");
  const fail = (t) => { box.replaceChildren(Object.assign(document.createElement("p"), { className: "small", textContent: t })); };
  if (!/^[A-Za-z0-9_-]{22}$/.test(id)) return fail("This link isn't complete.");
  let rec;
  try {
    const r = await fetch(C.pieces ? `${C.pieces}${id}.json` : `${C.apiBase}/api/piece/${id}`, { cache: "no-cache" });
    if (!r.ok) return fail(r.status === 404 || r.status === 403 ? "This was taken down, or the link is wrong." : "Couldn't load it. Try again in a minute.");
    rec = await r.json();
  } catch (e) { return fail("Couldn't load it. Try again in a minute."); }
  const ch = C.characters.find((c) => c.id === rec.character) || C.characters[0];
  document.body.dataset.char = ch.id;
  drawPiece(box, rec.text, rec.kind, ch.name);
  const title = box.querySelector("h1");
  document.title = `${title ? title.textContent : "Shared"} · Ayigora`;
  const what = { dialogue: "A conversation", argued: "A conversation, the person's side at its best", story: "A story", essay: "An essay" }[rec.kind] || "A piece";
  $("piece-from").textContent = `${what === "A conversation" ? "Shared" : what + ", written"} from a conversation on Ayigora. Names and other personal details were replaced.`;
  $("piece-about").textContent = `${ch.name} is an AI that asks why you believe what you believe. No flattery, no answers handed over.`;
  $("piece-from").hidden = false;
  $("piece-talk").href = `./?c=${encodeURIComponent(ch.id)}`;
  $("piece-talk").textContent = `Talk with ${ch.name}`;
  let mine = {};
  try { mine = JSON.parse(localStorage.getItem("ayigora-published") || "{}"); } catch (e) { /* none */ }
  if (mine[id]) {
    $("piece-own").hidden = false;
    $("piece-down").onclick = async () => {
      if (!confirm("Take this down? The link will stop working for everyone.")) return;
      try {
        const r = await fetch(`${C.apiBase}/api/piece-delete`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, token: mine[id].token }) });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.status);
        delete mine[id]; try { localStorage.setItem("ayigora-published", JSON.stringify(mine)); } catch (e) { /* ignore */ }
        fail("Taken down."); $("piece-own").hidden = true; $("piece-from").hidden = true;
      } catch (e) {
        if (C.wakeUrl) fetch(C.wakeUrl, { method: "POST" }).catch(() => {});      // it sleeps when idle
        alert(`Couldn't take it down (${e.message}). The server may be asleep: it's waking now, so try again in a minute or two.`);
      }
    };
  }
})();
