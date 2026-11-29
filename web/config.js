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
    { pcr0: "30f668472e6876d0617592b0184e6bcf384500928d48f83824c256bcb4704e9638db0a9ac5d10b6397afbc600f0e6bb5", commit: "ddcaa702e34bf40748da097bd920dbaec3927e99" },
  ],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
