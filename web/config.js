// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  // The characters this server offers; the first is picked unless ?c=<id> in the page's address picks another.
  characters: [
    { id: "midwife", name: "Midwife",
      blurb: "Midwife asks questions to help you see what you think, and why." },
    { id: "zarathustra", name: "Zarathustra",
      blurb: "Zarathustra dares you to make the values you live by your own." },
  ],
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // The enclave builds the page accepts: each PCR0 with the commit of this repository it was built from. The page
  // is published only if the public build (.github/workflows/enclave.yml) reproduced and attested every one of them
  // from that commit (.github/workflows/pages.yml, tools/verify_builds.py).
  builds: [
    { pcr0: "e075f8f33da0a52045cb27ed2242d9bc26d90db4277725b79da4f35b1474bdd0a36478a6d9123540269aebcfdaf7bbf0", commit: "09f8efc9d9ea30e6f1f0e30a5d6eb05d89f422bb" },
  ],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
