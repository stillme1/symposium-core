// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  // The characters this server offers; the first is picked unless ?c=<id> in the page's address picks another.
  characters: [
    { id: "midwife", name: "Midwife",
      blurb: "Midwife asks questions to help you see what you think, and why." },
    { id: "zarathustra", name: "Zarathustra",
      blurb: "Zarathustra dares you to make the values you live by your own." },
    { id: "v3", name: "Socrates", hidden: true,  // the early one-prompt version, kept to compare against: ?c=v3 only
      blurb: "The early version: one prompt and a reviewer, kept for comparison." },
  ],
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // The enclave builds the page accepts: each PCR0 with the commit of this repository it was built from. The page
  // is published only if the public build (.github/workflows/enclave.yml) reproduced and attested every one of them
  // from that commit (.github/workflows/pages.yml, tools/verify_builds.py).
  builds: [
    { pcr0: "e79cae0c95ecbc5c349dc056be94364ca0346dafcbfb3fe97cbf8760527a6140e0b323521bcc549297ccbeb9c521d5ee", commit: "10b81755434f086e80054cbe6c7416400afa7c32" },
  ],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
