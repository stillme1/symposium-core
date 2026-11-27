// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  name: "Midwife",                              // the character's display name
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // PCR0s of enclave builds, as printed by the public build (.github/workflows/enclave.yml) and by the server's own
  // build. Only a build listed here can show green, and only on the GitHub Pages copy of this page.
  expectedPcr0: ["190772b7c09b92a994e8cce440385ff1636afeecfdc27d5a307699a1fb64c515e4ff36682bc93b8a1c99eecda477c13f"],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
