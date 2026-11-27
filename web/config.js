// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  // The characters this server offers, in order; the first is the default. ?c=<id> in the page's address picks one.
  characters: [
    { id: "midwife", name: "Midwife",
      blurb: "Talk through something on your mind. Midwife asks questions to help you see what you think, and why." },
    { id: "zarathustra", name: "Zarathustra",
      blurb: "Talk through something on your mind. Zarathustra dares you to make the values you live by your own." },
  ],
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // PCR0s of enclave builds, as printed by the public build (.github/workflows/enclave.yml) and by the server's own
  // build. Only a build listed here can show green, and only on the GitHub Pages copy of this page.
  expectedPcr0: ["1f12aa03f968b88c0087014de6f7ca9da1ebd9017bf9c7c26732fbe14739b91d06249388514e79935517bb9900396aae"],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
