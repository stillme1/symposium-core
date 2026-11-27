// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  name: "Midwife",                              // the character's display name
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // PCR0s of enclave builds, as printed by the public build (.github/workflows/enclave.yml) and by the server's own
  // build. Only a build listed here can show green, and only on the GitHub Pages copy of this page.
  expectedPcr0: ["0e2e0bccb4a1de8c83f643c7907dc5010cac29f5f9e51e9b77914d1d8d35fc0a81604e22cd72c98eda5e177efe921b82"],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
