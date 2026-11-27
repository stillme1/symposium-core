// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  // The characters this server offers, in order; the first is the default. ?c=<id> in the page's address picks one.
  // short: the name shown in the dialogue; note: a small label beside the choice.
  characters: [
    { id: "midwife", name: "Midwife",
      blurb: "Talk through something on your mind. Midwife asks questions to help you see what you think, and why." },
    { id: "zarathustra", name: "Zarathustra",
      blurb: "Talk through something on your mind. Zarathustra asks whether the values you live by are really yours." },
    { id: "zarathustra_exp", name: "Zarathustra (with experience)", short: "Zarathustra", note: "experimental",
      blurb: "Zarathustra, who also argues from his own premises when the talk reaches them: as his way, never as yours." },
  ],
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // PCR0s of enclave builds, as printed by the public build (.github/workflows/enclave.yml) and by the server's own
  // build. Only a build listed here can show green, and only on the GitHub Pages copy of this page.
  expectedPcr0: ["1b4ba1396d35ccb3286ea5792871a427f821393cf3a3ac3403be83a7e30f7b9bf44bbf9fc71e2c5fb1659e3c44313471"],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
