// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  name: "Midwife",                              // the character's display name
  apiBase: "https://15-135-6-65.sslip.io",      // the server (host relay); "" = the origin that served the page
  // PCR0s of enclave builds, as printed by the public build (.github/workflows/enclave.yml) and by the server's own
  // build. Only a build listed here verifies. Empty = nothing verifies.
  expectedPcr0: [],
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
