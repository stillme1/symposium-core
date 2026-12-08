// Runs before the page draws: someone signed in on this browser (or arriving from a sign-in link) goes straight to a
// "checking the seal" screen instead of the landing; app.js takes it from there (the chat, or the landing if the
// session turns out to be over). It reads only whether a session is kept; it sends nothing.
try {
  if (localStorage.getItem("ayigora-session") || /^#signin=/.test(location.hash)) document.documentElement.classList.add("returning");
} catch (e) { /* storage off: the landing, as before */ }
