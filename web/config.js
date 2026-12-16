// Deployment settings. This file is part of the published page (GitHub Pages, from this repository), so users can
// audit it, and every change to it is public in the repository's history.
window.MIDWIFE_CONFIG = {
  // The characters this server offers; the first is picked unless ?c=<id> in the page's address picks another.
  characters: [
    { id: "midwife", name: "Midwife", after: "After Plato's Socrates",
      quote: "I don't know the answer. I think you might.",
      about: "Asks, and tests what you say against your own life.",
      opening: "Tell me something you believe, about anything. I'll ask you why." },   // shown at once; the enclave's own line wins
    { id: "zarathustra", name: "Zarathustra", after: "After Nietzsche", hidden: true,   // owner, 2026-12-07: off until rebuilt and tested
      quote: "I'll say where I stand. Then you choose, and you pay for it.",
      about: "Blunt. Hard on your reasons, never on your choice." },
  ],
  apiBase: "https://api.ayigora.com",           // the server (host relay); "" = the origin that served the page
  // Where published Share pages are read from (the server keeps them there, readable by anyone with the link, so they
  // load while the server sleeps); "" = the server itself (/api/piece/<id>)
  pieces: "https://ayigora-pieces.s3.ap-southeast-2.amazonaws.com/p/",
  // Share links: a small page per piece with its title and first lines, for link previews (WhatsApp and the like
  // can't see a "#"), which sends people on to read#<id>; "" = share read#<id> itself
  readBase: "https://read.ayigora.com/",
  // The server sleeps when idle; if it doesn't answer, the page POSTs here to start it ("" = no waking)
  wakeUrl: "https://hvp7gi4p3y36kkhvonfnrbpycm0igguk.lambda-url.ap-southeast-2.on.aws/",
  // The enclave builds the page accepts: each PCR0 with the commit of this repository it was built from. The page
  // is published only if the public build (.github/workflows/enclave.yml) reproduced and attested every one of them
  // from that commit (.github/workflows/pages.yml, tools/verify_builds.py).
  builds: [
    { pcr0: "a9a25274967665f1a9ea4485c91a493ce1da38844f46be30801d9d00a672736f17ba025638b525e0aba93343a7320e96", commit: "90cab36ac85f02698fe70ff6d9aed711e54e65f2" },
    { pcr0: "ea7b0e6c9482083f16bc92fa732f6693489ffe0e9ced014bb7e2889263049d4601ab54996c4773cd11ecef388b4abfaf", commit: "dbf88b6e89eb8dd56be6e5f53b6ad3c9b52ba6d8" },
    { pcr0: "0ce80be8a61c0cd60696978166325e859c940aabf84b7566516ec4ff3f595947ac17e56ff52b679a29e55776fb772ad5", commit: "afec45964debb986a3181b9735df31c3b20196b7" },
    { pcr0: "e7091a437e9a369f84bc9672830abc8b9137db99fd764e4edb13c0dd45c61ed7aa15b4518a5a76d97473aa70f6a98ef3", commit: "613cd783791757c63eee3884ae80fad9c87a2ef9" },
    { pcr0: "4c071c7eb3a70654c1dd9a1f81c65a96fa43477b082915a7b0429f46f4a91d2ccc0072f5996156f28b50f9477b89f856", commit: "fe546a015bcb01f986347d1371affbbba8ef30ef" },
    { pcr0: "0bb088a2318639c435ccf023f0dfdba75d309311dcd6686990e35b4646a5b439a365916cccbf4cd10b8e69a3c2d63ea4", commit: "168c6d1e316adbd9e69384d35e682954e70bea1b" },
    { pcr0: "e94a5d22c5a065137bc45eda90472af4f2fc390c4ba37d420bfd9bacee53ac1c540d37881a927a7d05188df43a708dde", commit: "cdbd6aebd9a43d754db9f599bf6095970a396a76" },
    { pcr0: "378952d22f9c66c39535a891527315936826ba3ffe0a694bf1f05a9742f39b187a77d9981e224a0d94dfe20684bf0b7b", commit: "1ecc7ae41579e9a2fb8e3f02bf5737e7bd884110" },
    { pcr0: "bdf7a21c895a676101896cc367b59c55a8dab774309eaa8bbf3a21f7dd6599137ab296fcada66b56b61348b955ad83e3", commit: "8b6e479e608d3f301b13d0f18036c17dff10bb88" },
    { pcr0: "6f62fa5c99ea403f6c48aa76781a28dc01cdc4563b11ce06d1cdc024ad7e525ccb7c44289289cc98d38fa9579b77a85b", commit: "4bf069a4fb918650724c95543f9748598de13cea" },
    { pcr0: "a9c7ad0dfc8b65f0f86ebe08492c32c57b07225757353c2f8dad1beceda17bb2295a363ec904f9c55a9f14e4cf6d1637", commit: "0da6532f65309e689366cf2fe8f6ee6d0d0b27df" },
    { pcr0: "d82cd5ff2361d7d251175c5f4149b4b8e33f07abb92041bbf2d790dcabcb8e50d8749bc84806e66efdc8da432b62007b", commit: "5906528889315f4f34c1278942fc416dc5e38795" },
    { pcr0: "a3ac86b6c93fc7e5290efcc09be5f3912f3b01ba868d9fafb7786be6354c9b93773d3d03ba079b706456c4f23b35a989", commit: "7b658edcf7b95aa0ceaa99bcebc92f5d9d81e2af" },
    { pcr0: "d153f7a7b6005e09f13ebebee32b033e99afa5df9f2b65a4a915b49387f38bc0676311d69f13dbb28355fc2b1eab1494", commit: "bb32175fcacd8ec473486615c086f74713d2ab0a" },
    { pcr0: "6d53d3e1febdfb1d67819c6c6ce426c36d98642e7df25f870e5dad97cfd5f19ffecba03f35751becba471663850b884a", commit: "56a629426bf53f358cdb6047b0f33635c1757957" },
    { pcr0: "1ed114d84e339f80503b5c3ed0cbf764d1d387bb08e94c837322333d0e09e4db937e19bbc4e1163c260db41c66ff0b7a", commit: "45dd1f635da10387c3cedbe2ef4e708e8fdc6e03" },
    { pcr0: "582481c02bdaeea1c2c3b2595f2130248a0f9dab38b2aaa33d816efabf5683a3f3b83cf1b0bf767778b319c4c976edd3", commit: "4663a67488d28f4fc97e891c261b1200f5a1565f" },
    { pcr0: "7212273ea2bb4fb1906fa236866e47f1e9949da7472993c84b375e3045bf265dbd7d9d9fbd4cb2a0c2d372deffb18e06", commit: "a5add7a56fedd122022d8bd7dc7fe7af8493d385" },
    { pcr0: "f6ce494e854d69bf2e917fd7a1d5031e87b042ede2218e27d30dac3a888ad4f4a6c930eb4d1d77b8ad0fb1449f6bb7b6", commit: "9a2aee9941f8970fb1c63b096235ad46281d4036" },
    { pcr0: "5699d932a601705285033bbae7a87b9d76a1198d1335d037bd5a9e520f255e13614d84518dcd29cc3d7e9d13a3a1902e", commit: "95f2f7baffd44abf852fe7de50c77ac939161829" },
    { pcr0: "b6e56069c6498c7624bc7e72cb5e36eb59b4caf901ad2f2f1b60d6f46e36b59d16de51bb061de9146825078e0014841b", commit: "e57022e3310ca7a73b81c883627408ef472275bc" },
    { pcr0: "557024db318919608b85c2666b45cf421cb991770cdbd24ee503af91ceb05b953c7c23c1067638a197e1e18534e51604", commit: "e74daf58b05248ebc8c1e43fca40fafb7013a384" },
    { pcr0: "82e4c21c69724f3e8ed404a6bdeaed79940bb6b2e119b3cc75c8e79bbe93f1ddbc9d34f101d388f50d7945a0e3a1e829", commit: "b5868759356c4a6ffce87cf426f8237b7c51e5e4" },
    { pcr0: "c25f3ccafe3e3a45f7be74dea5f61dfe0084f9a3ab555e76e1a0ac732f589f3e43d6f538992ba7868ec3d38f0e4d37fc", commit: "e3c2261c933cff0190a5f3e1189420d1c90044ce" },
    { pcr0: "4d36cb1ff1cc839da7af56f963754c42e44a153881b17f8ca66e9efb700f0ef4d317ad106fb7704dd8da7682b3481d16", commit: "d4d74058b61458458e1e01fee901630c68a750c3" },
    { pcr0: "11b0075f6994f32cffe8b9b20d3316d777f264f521b1528d3d62093f77997ecd37961676e7eaf96d3c89161c1ea08fbc", commit: "b9f32dd120ac2e7001dbeabe146c5187265616eb" },
    { pcr0: "60a9c7abe4f0e872c02499d7ceb2f542edabd2da01ad940f50156dd521e61f9fc4b827ef543992bc2fa22027e43ab7e6", commit: "b322fb83b11f9c6cf4468847a729c1442211b697" },
    { pcr0: "374568261e26bba83d231cd589c229579a5a7e24d7c81e4067595ad59fe1a1a15e78624423260e09aab26278a048f10f", commit: "9b0c96408111f138b20b2dc4ccbad863938e84bb" },
  ],
  // Accounts: sign in by email link (signin.html), a free week, then a subscription; the server needs ACCOUNTS=1
  accounts: true,
  portal: "https://customer.dodopayments.com/login/bus_0NtP2KiDUXmN3MFTbUHZY",            // Dodo's static customer-portal link (…customer.dodopayments.com/login/<business id>)
  checkout: "https://checkout.dodopayments.com/buy/pdt_0Nu4r1tVPklEFySY4wMnU?quantity=1",          // the Dodo Payments checkout link for $7.99 a month ("" = subscribe by writing to support)
  checkoutMax: "https://checkout.dodopayments.com/buy/pdt_0Nu4r1zmU857vvUKBcj13?quantity=1",       // the Dodo checkout link for Max, $15.99 a month ("" = by writing to support)
  emailSignin: true,                            // the emailed sign-in link (SES production access granted 2026-12-09)
  googleClientId: "251044469685-bo36eemdaqsrl2ui99p408pnp3pgq5cf.apps.googleusercontent.com",   // "Sign in with Google" on signin.html ("" = off)
  turnstileSiteKey: "0x4AAAAAAGgqg32j1HRd7Pxu", // Cloudflare Turnstile on signin.html ("" = no robot check)
  allowDev: false,                              // true only for local testing: accepts dev-mode attestation, with a warning
};
