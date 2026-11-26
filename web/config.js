// Deployment settings. This file is part of the published page, so users can audit it.
window.MIDWIFE_CONFIG = {
  name: "Midwife",           // the character's display name
  apiBase: "",               // e.g. "https://midwife.example.com" (the host relay). "" = same origin.
  expectedPcr0: [],          // PCR0 hashes of published enclave builds (hex). Empty = nothing verifies.
  allowDev: false,           // true only for local testing: accepts dev-mode attestation, with a warning.
};
