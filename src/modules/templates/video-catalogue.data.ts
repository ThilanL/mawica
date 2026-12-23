/**
 * STANDARD video card catalogue. Written by scripts/video-cards.mts (npm run video-cards -- apply); safe to edit by hand for
 * metadata (title, copy, status, rights, season, order), then run `npm run video-cards -- verify`. Asset blocks describe files under
 * public/art/cards/video/ and must match them (checked by tests/video-cards-assets.test.ts).
 * Every entry is STANDARD: the server tier comes from templateTier() in registry.ts. See docs/standard-video-cards/.
 */
import type { VideoCardData } from "./video-types";

export const VIDEO_TEMPLATE_KEYS = [
  "make-a-wish",
  "birthday-surprise",
  "little-royal-adventure",
  "dino-birthday-adventure",
  "birthday-beyond-the-stars",
  "unicorn-dreamland",
  "my-little-dragon",
  "birthday-superhero",
  "birthday-grand-prix",
  "elephants-big-surprise",
  "panda-party",
  "puppy-birthday-delivery",
  "purr-fect-birthday",
  "jungle-birthday-party",
  "mum-my-first-love",
  "a-mothers-love",
  "dad-my-forever-hero",
  "timeless-love-for-dad",
  "grandmas-warm-embrace",
  "grandpas-golden-memories",
  "midnight-magic",
  "beautiful-new-beginning",
  "journey-into-tomorrow",
  "another-beautiful-year",
  "you-did-it",
  "sending-you-sunshine",
  "hug-across-the-distance",
  "brighter-days-ahead",
  "santas-magical-journey",
  "christmas-tree-sparkle",
  "christmas-teddy-surprise",
  "little-snowmans-christmas",
  "christmas-with-mum",
  "christmas-with-dad",
  "home-for-christmas",
  "christmas-wish-factory",
  "christmas-love-story",
  "australian-christmas",
] as const;

export type VideoTemplateKey = (typeof VIDEO_TEMPLATE_KEYS)[number];

export const videoCardData: Record<VideoTemplateKey, VideoCardData> = {
  "make-a-wish": {
    "key": "make-a-wish",
    "title": "Make a Wish",
    "occasion": "Birthday",
    "description": "A glittering three-tier cake, golden sparklers and a ballroom full of friends.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "birthday",
    "tags": [
      "birthday",
      "cake",
      "celebration"
    ],
    "embeddedGreeting": "Happy Birthday",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday! May this year bring you every wish you make tonight, and a few you haven't dreamed of yet.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 10,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/make-a-wish/v2/card.mp4",
        "bytes": 11942140,
        "sha256": "c2025e5b588961a3621b66ecc20189898cfedece0e4f02ffad1badad0435d9e1"
      },
      "light": {
        "src": "/art/cards/video/make-a-wish/v2/card-light.mp4",
        "bytes": 893462,
        "sha256": "be39c303087761f2dc4c5afa112dd0d23a3f8f074dca7b0d3d74d711b96d5fbb",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/make-a-wish/v2/poster.webp",
        "bytes": 78866,
        "sha256": "7f78aa995410c3a1176c5ac86bbcd3850b4bb303a617754f6e0399d93bd12696",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "c2025e5b588961a3621b66ecc20189898cfedece0e4f02ffad1badad0435d9e1",
        "bytes": 11942140,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/make-a-wish/v2/share.jpg",
        "bytes": 89684,
        "sha256": "b3d3a13cb70963b38c888844f38a98cbe27b7b5fdd10c805a659209a9e910311",
        "width": 1200,
        "height": 630
      }
    }
  },
  "birthday-surprise": {
    "key": "birthday-surprise",
    "title": "Birthday Surprise",
    "occasion": "Birthday",
    "description": "A teddy bear opens a present and the room bursts into hearts, stars and balloons.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "birthday",
    "tags": [
      "birthday",
      "teddy",
      "gift"
    ],
    "embeddedGreeting": "Happy Birthday",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday! Wishing you a day full of surprises, laughter and everyone who loves you.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 20,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/birthday-surprise/v2/card.mp4",
        "bytes": 10170929,
        "sha256": "227346c0089364b8d720f1df73b85ec63216912472af57e9f38277374e265704"
      },
      "light": {
        "src": "/art/cards/video/birthday-surprise/v2/card-light.mp4",
        "bytes": 882547,
        "sha256": "5e9bc3552220e285c1a2dce7d0107c8256c02d1254556147e065690b5a2bb6df",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/birthday-surprise/v2/poster.webp",
        "bytes": 64024,
        "sha256": "b3863f96d59edc649c1096ac213e84e54f4387c98b4efecf508ad48af1e59231",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "227346c0089364b8d720f1df73b85ec63216912472af57e9f38277374e265704",
        "bytes": 10170929,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/birthday-surprise/v2/share.jpg",
        "bytes": 81161,
        "sha256": "0609f4b4734f971277c1469daf2964b10e7f607a9cd28a9bf1698a29bc697fb3",
        "width": 1200,
        "height": 630
      }
    }
  },
  "little-royal-adventure": {
    "key": "little-royal-adventure",
    "title": "Little Royal Adventure",
    "occasion": "Kids' Birthday",
    "description": "A fairytale castle, a sparkling crown and fireworks fit for royalty.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "castle",
      "crown"
    ],
    "embeddedGreeting": "Happy Birthday, Little Royalty!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday to our little royal! May your day be as magical as a fairytale.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 30,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/little-royal-adventure/v2/card.mp4",
        "bytes": 13382280,
        "sha256": "e2b376ae7c1f3fd342c3b32972ccebb4d9ba64b522b7a9878588ee2ec2b40e88"
      },
      "light": {
        "src": "/art/cards/video/little-royal-adventure/v2/card-light.mp4",
        "bytes": 867049,
        "sha256": "6ed6a1ec1669408194aad4acb81a2c9d78f0e64aacb2460c9dff6c60ae2c3c55",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/little-royal-adventure/v2/poster.webp",
        "bytes": 84128,
        "sha256": "3ffaed54ffbf2e41fee0f5579be5ad22566dcf35015e76a494a427df57699f5e",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "e2b376ae7c1f3fd342c3b32972ccebb4d9ba64b522b7a9878588ee2ec2b40e88",
        "bytes": 13382280,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/little-royal-adventure/v2/share.jpg",
        "bytes": 90627,
        "sha256": "3ab108fd3f4841743281bee6f9ee1eb95371d358ad5a30238f84eba390a6f7de",
        "width": 1200,
        "height": 630
      }
    }
  },
  "dino-birthday-adventure": {
    "key": "dino-birthday-adventure",
    "title": "My First ROAR-some Birthday",
    "occasion": "First Birthday",
    "description": "A baby dinosaur, a cake with one candle and a jungle full of balloons, for a very first birthday.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "dinosaur",
      "first-birthday"
    ],
    "embeddedGreeting": "Have a ROAR-some Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy first birthday! One whole year of giggles, cuddles and ROAR-some adventures. We love you so much.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 40,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/dino-birthday-adventure/v2/card.mp4",
        "bytes": 13411468,
        "sha256": "efe61db90b9e8b3604fd119891ada97eab10a0712d80835eb33b50fea8a0c589"
      },
      "light": {
        "src": "/art/cards/video/dino-birthday-adventure/v2/card-light.mp4",
        "bytes": 889158,
        "sha256": "8c287d5ad06633140b934acdbd64ee6ba8cda9b8f3ac655af20213c29a8579c6",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/dino-birthday-adventure/v2/poster.webp",
        "bytes": 105282,
        "sha256": "98ec6bb3ac0cc033e243eb339b55616e23fab2a859b5385a67443be4cd4159af",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "efe61db90b9e8b3604fd119891ada97eab10a0712d80835eb33b50fea8a0c589",
        "bytes": 13411468,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/dino-birthday-adventure/v2/share.jpg",
        "bytes": 111737,
        "sha256": "71744fc9553532067c753657d1fc8062e12fa0388d62b8b326f9c27fe857a03f",
        "width": 1200,
        "height": 630
      }
    }
  },
  "birthday-beyond-the-stars": {
    "key": "birthday-beyond-the-stars",
    "title": "Birthday Beyond the Stars",
    "occasion": "Kids' Birthday",
    "description": "A rocket ride through the galaxy to a little astronaut waving from the Moon.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "space",
      "astronaut"
    ],
    "embeddedGreeting": "Happy Birthday, Little Star!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, little star! Here's to a year that's out of this world.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 50,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/birthday-beyond-the-stars/v2/card.mp4",
        "bytes": 8600971,
        "sha256": "c4315ba72ee0ee768468c62ce6167470b9fd54a149771b7723a08712e812d8d3"
      },
      "light": {
        "src": "/art/cards/video/birthday-beyond-the-stars/v2/card-light.mp4",
        "bytes": 879704,
        "sha256": "9fe84a8d0bc35fb5e6ac2db9bdf0f54f7a44226061face877f2fdaf970273e45",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/birthday-beyond-the-stars/v2/poster.webp",
        "bytes": 67364,
        "sha256": "6a92aadf94bb8d8466b5bbaba68bde35d1fba27240c1aa5523151d528f4c54d5",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "c4315ba72ee0ee768468c62ce6167470b9fd54a149771b7723a08712e812d8d3",
        "bytes": 8600971,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/birthday-beyond-the-stars/v2/share.jpg",
        "bytes": 78453,
        "sha256": "bdde86200db37466e32f1167424e2a8aaed91bcb10d6be42699d809cf410d2fc",
        "width": 1200,
        "height": 630
      }
    }
  },
  "unicorn-dreamland": {
    "key": "unicorn-dreamland",
    "title": "Unicorn Dreamland",
    "occasion": "Kids' Birthday",
    "description": "A unicorn gallops across a rainbow above the pastel clouds.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "unicorn",
      "rainbow"
    ],
    "embeddedGreeting": "Have a Magical Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Have the most magical birthday! May your day be full of rainbows, sparkles and sweet dreams.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 60,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/unicorn-dreamland/v2/card.mp4",
        "bytes": 7470397,
        "sha256": "51c86186112fd5bd2643bb7b37a4923dd3879e3b6b62e5aef262f9f5aa1bdbeb"
      },
      "light": {
        "src": "/art/cards/video/unicorn-dreamland/v2/card-light.mp4",
        "bytes": 838109,
        "sha256": "df7aa201b85d54386b54d65cb05d62eb834863a3cc9aafda91abb66355c1dbb7",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/unicorn-dreamland/v2/poster.webp",
        "bytes": 58008,
        "sha256": "0faa80c19b53f87ef4ea1694cdc24ae01aa1b771312dbe1ede097c5b4b159935",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "51c86186112fd5bd2643bb7b37a4923dd3879e3b6b62e5aef262f9f5aa1bdbeb",
        "bytes": 7470397,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/unicorn-dreamland/v2/share.jpg",
        "bytes": 71783,
        "sha256": "b5275da40e6f6a04f38f21f7fa62713181d9fdbd817ff1644a141ac29aab10df",
        "width": 1200,
        "height": 630
      }
    }
  },
  "my-little-dragon": {
    "key": "my-little-dragon",
    "title": "My Little Dragon",
    "occasion": "Kids' Birthday",
    "description": "A golden baby dragon finds a birthday cupcake in a glowing enchanted forest.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "dragon",
      "fantasy"
    ],
    "embeddedGreeting": "Have a Legendary Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday! Wishing you a truly legendary day full of adventure and magic.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 70,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/my-little-dragon/v2/card.mp4",
        "bytes": 10513787,
        "sha256": "096927993b625706cfab23a8e84ba96d6e91953eaafc5405a61acaf92808e1b2"
      },
      "light": {
        "src": "/art/cards/video/my-little-dragon/v2/card-light.mp4",
        "bytes": 888772,
        "sha256": "40ecc2be3559c3a0c20c399ab1cbf49caf40eefd9e7bc1819c2a624ae278b66a",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/my-little-dragon/v2/poster.webp",
        "bytes": 74700,
        "sha256": "49055eae7d29bc4eac7f73fa5d0a78af9441aebb3b1fcb94eba3aa7e397e2fd3",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "096927993b625706cfab23a8e84ba96d6e91953eaafc5405a61acaf92808e1b2",
        "bytes": 10513787,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/my-little-dragon/v2/share.jpg",
        "bytes": 89292,
        "sha256": "2a2a2d8728c3f491bc4214f1dabde50e0297f816c6abfd8d4816628abf176a33",
        "width": 1200,
        "height": 630
      }
    }
  },
  "birthday-superhero": {
    "key": "birthday-superhero",
    "title": "Birthday Superhero",
    "occasion": "Kids' Birthday",
    "description": "A young superhero soars over the city as birthday fireworks light the sky.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "superhero"
    ],
    "embeddedGreeting": "Happy Birthday, Superhero!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, superhero! You make every day brighter. Have an amazing day.",
    "status": "held",
    "holdReason": "Held by the owner: awaiting a replacement video with a completely original superhero character (VC1 flag F1).",
    "rights": {
      "status": "unverified",
      "note": "Generated on Leonardo.Ai (Hailuo model); C2PA content credentials present. Commercial-use plan, terms and reference-image rights not yet evidenced. C2PA is provenance, not proof of rights."
    },
    "season": null,
    "order": 80,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 1,
      "profile": "h264-high-crf22-aac128-faststart-v1",
      "video": {
        "src": "/art/cards/video/birthday-superhero/v1/card.mp4",
        "bytes": 3625392,
        "sha256": "2e1675b0d4f211eedb113ae0771ccd129a974f24ba3a6dcb412e2ae295eb094f"
      },
      "poster": {
        "src": "/art/cards/video/birthday-superhero/v1/poster.webp",
        "bytes": 55476,
        "sha256": "4ebb06df49384b4b684156f3f5bc4f374849598d9e30b1f1bf8ac6576a932a71",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "9f087ccd12eeac57019811237cee177af80efba9fcd3b0ce93d520e2b0c33769",
        "bytes": 10847324,
        "provenance": "Leonardo.Ai C2PA (trainedAlgorithmicMedia), original kept outside Git"
      },
      "light": {
        "src": "/art/cards/video/birthday-superhero/v1/card-light.mp4",
        "bytes": 862269,
        "sha256": "2639c4a0806abd2c58433f450bdc30e1e5dc3b904dcc177a10fc708eb60c9813",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-v1"
      }
    }
  },
  "birthday-grand-prix": {
    "key": "birthday-grand-prix",
    "title": "Birthday Grand Prix",
    "occasion": "Kids' Birthday",
    "description": "A race car drifts across the finish line under a sky of fireworks.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "racing",
      "car"
    ],
    "embeddedGreeting": "Happy Birthday, Champion!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, champion! Wishing you a year in the fast lane.",
    "status": "held",
    "holdReason": "Held by the owner: the brand-like 'oobo' trackside banner in the opening frames needs review or replacement (VC1 flag F3). The source asset is not cropped or modified.",
    "rights": {
      "status": "unverified",
      "note": "Generated on Leonardo.Ai (Hailuo model); C2PA content credentials present. Commercial-use plan, terms and reference-image rights not yet evidenced. C2PA is provenance, not proof of rights."
    },
    "season": null,
    "order": 90,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 1,
      "profile": "h264-high-crf22-aac128-faststart-v1",
      "video": {
        "src": "/art/cards/video/birthday-grand-prix/v1/card.mp4",
        "bytes": 3485852,
        "sha256": "b58678989f28b0b154f193f9781580102c91c366d66740d1cf16bcafce1cfb35"
      },
      "poster": {
        "src": "/art/cards/video/birthday-grand-prix/v1/poster.webp",
        "bytes": 53634,
        "sha256": "89109de3c4483ac9e8668d532c15fc669a5ff1f31e5e60a9a2d98aa10f72524e",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "20e50fe534f01468db66cd6c91d559b716d59d2f44b08fb61a65b13fef5c542b",
        "bytes": 10155979,
        "provenance": "Leonardo.Ai C2PA (trainedAlgorithmicMedia), original kept outside Git"
      },
      "light": {
        "src": "/art/cards/video/birthday-grand-prix/v1/card-light.mp4",
        "bytes": 838492,
        "sha256": "70ea989d169cdc8e91dd4346ac952f407a81af6befd6b9af5384fa3ba824bb8f",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-v1"
      }
    }
  },
  "elephants-big-surprise": {
    "key": "elephants-big-surprise",
    "title": "Elephant's Big Surprise",
    "occasion": "Birthday · Animals",
    "description": "A baby elephant brings a bunch of balloons through the tropical flowers.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "animals",
      "elephant"
    ],
    "embeddedGreeting": "Big Hugs & Happy Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Big hugs and happy birthday! Have a wonderful day.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 100,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/elephants-big-surprise/v2/card.mp4",
        "bytes": 9726493,
        "sha256": "0ff077d5b886adaebfaf2cceef498178eb97c37a1ccbcc751f7d1253137b6fc6"
      },
      "light": {
        "src": "/art/cards/video/elephants-big-surprise/v2/card-light.mp4",
        "bytes": 792734,
        "sha256": "d02c62f51a7c5d90449e0f63d11a2905f7f188aca98fac0397a879557c3ba145",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/elephants-big-surprise/v2/poster.webp",
        "bytes": 69708,
        "sha256": "c54ad59f31d5851bc79723381bd2198296e85a0bd0271d95f7e4d9c7e82cd0cd",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "0ff077d5b886adaebfaf2cceef498178eb97c37a1ccbcc751f7d1253137b6fc6",
        "bytes": 9726493,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/elephants-big-surprise/v2/share.jpg",
        "bytes": 82169,
        "sha256": "302d43dadb61ba38b8c54c8a637338b4c257c16a13e16adcb9450d5e47d5b9ac",
        "width": 1200,
        "height": 630
      }
    }
  },
  "panda-party": {
    "key": "panda-party",
    "title": "Panda Party",
    "occasion": "Birthday · Animals",
    "description": "Pandas bring presents under glowing lanterns in a bamboo forest.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "animals",
      "panda"
    ],
    "embeddedGreeting": "Have a Beary Happy Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Have a beary happy birthday! Wishing you cuddles, cake and lots of fun.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 110,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/panda-party/v2/card.mp4",
        "bytes": 9162751,
        "sha256": "1ab5baa116f6b8bb4be22b9e452ec79166294dc0c036c2b1b143fefe47417873"
      },
      "light": {
        "src": "/art/cards/video/panda-party/v2/card-light.mp4",
        "bytes": 851555,
        "sha256": "6a465b7171f45523fcb01ac02df93bc16a16316f366600e980eb96f84a9b4241",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/panda-party/v2/poster.webp",
        "bytes": 78980,
        "sha256": "f2cd4bb8fb9260e59b05d1d4114c7518c6a682b760dd3271707fde2c42dff0bb",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "1ab5baa116f6b8bb4be22b9e452ec79166294dc0c036c2b1b143fefe47417873",
        "bytes": 9162751,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/panda-party/v2/share.jpg",
        "bytes": 94193,
        "sha256": "e35b10f80e49500b30b15ce7d974cf196c6305d98b2bb3270cd63bf1c1759314",
        "width": 1200,
        "height": 630
      }
    }
  },
  "puppy-birthday-delivery": {
    "key": "puppy-birthday-delivery",
    "title": "Puppy Birthday Delivery",
    "occasion": "Birthday · Animals",
    "description": "A golden retriever puppy trots down a garden path with a present just for you.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "animals",
      "puppy"
    ],
    "embeddedGreeting": "Have a Pawsome Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Have a pawsome birthday! Sending you tail wags and lots of love.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 120,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/puppy-birthday-delivery/v2/card.mp4",
        "bytes": 10502948,
        "sha256": "c1008962c81ea13c15be0533b69b35d5ddaac6f1622eda93e4e7735bd4542ba5"
      },
      "light": {
        "src": "/art/cards/video/puppy-birthday-delivery/v2/card-light.mp4",
        "bytes": 873653,
        "sha256": "7b8d0b867e1ed7c3e766bfd8ee1086b191f5f229e7bc132a80af7bc0b17d32c0",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/puppy-birthday-delivery/v2/poster.webp",
        "bytes": 86064,
        "sha256": "3c73a0b05925addbca3d07404ee3fa20008dfb9bf9545615e8f6a638b1a8ae11",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "c1008962c81ea13c15be0533b69b35d5ddaac6f1622eda93e4e7735bd4542ba5",
        "bytes": 10502948,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/puppy-birthday-delivery/v2/share.jpg",
        "bytes": 93636,
        "sha256": "7363354e319f0d7f5ec8650bca629aa686d9df73af297bd2aa4b9c1926b9222f",
        "width": 1200,
        "height": 630
      }
    }
  },
  "purr-fect-birthday": {
    "key": "purr-fect-birthday",
    "title": "A Purr-fect Birthday",
    "occasion": "Birthday · Animals",
    "description": "A curious kitten follows glowing paw prints to a birthday surprise.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "animals",
      "kitten"
    ],
    "embeddedGreeting": "Have a Purr-fect Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Have a purr-fect birthday! Wishing you a cosy, happy day.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 130,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/purr-fect-birthday/v2/card.mp4",
        "bytes": 8069200,
        "sha256": "bd159e8da496af5de2ed92b8ef0106aba18f89dcb2da481ce73517448cc5709c"
      },
      "light": {
        "src": "/art/cards/video/purr-fect-birthday/v2/card-light.mp4",
        "bytes": 847031,
        "sha256": "6da79a479f42fc570f5619e69d3595da6e55175255e1257c33d5c88cd9c0bc7c",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/purr-fect-birthday/v2/poster.webp",
        "bytes": 60292,
        "sha256": "917c7f22df8455e57f8bc0112763fed3a209d245fb344ca4985c8ee3104da6df",
        "width": 480,
        "height": 840,
        "atSec": 4.6
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "bd159e8da496af5de2ed92b8ef0106aba18f89dcb2da481ce73517448cc5709c",
        "bytes": 8069200,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/purr-fect-birthday/v2/share.jpg",
        "bytes": 75224,
        "sha256": "bb9e04b0d7a853363857672e4d5191a119b6e6553fb85b6ecc5e1f96000f2fef",
        "width": 1200,
        "height": 630
      }
    }
  },
  "jungle-birthday-party": {
    "key": "jungle-birthday-party",
    "title": "Jungle Birthday Party",
    "occasion": "Birthday · Animals",
    "description": "Elephants, giraffes and zebras gather by a waterfall for a jungle party.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "kids",
    "tags": [
      "birthday",
      "animals",
      "jungle"
    ],
    "embeddedGreeting": "Let's Go Wild! Happy Birthday!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Let's go wild! Happy birthday, and have the best day ever.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 140,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/jungle-birthday-party/v2/card.mp4",
        "bytes": 11158091,
        "sha256": "ff2a68103031942fdb6f9622a06afb9cd4ed99422a2c1a9cfa02692d0d030d94"
      },
      "light": {
        "src": "/art/cards/video/jungle-birthday-party/v2/card-light.mp4",
        "bytes": 887920,
        "sha256": "87e0241cb001f1856bd22ecf792482b0ee4a5db4f1311a0f07c983cc9b8b52b5",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/jungle-birthday-party/v2/poster.webp",
        "bytes": 88392,
        "sha256": "176a73d416f9ec594e9d6d77b0b51c87fa23cb4ddbfe9499280dce917f3ab318",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "ff2a68103031942fdb6f9622a06afb9cd4ed99422a2c1a9cfa02692d0d030d94",
        "bytes": 11158091,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/jungle-birthday-party/v2/share.jpg",
        "bytes": 97731,
        "sha256": "f5121d495f967bcea81e0b3360acb65dd87edf86352db42d7604127372c9cf0a",
        "width": 1200,
        "height": 630
      }
    }
  },
  "mum-my-first-love": {
    "key": "mum-my-first-love",
    "title": "Mum, My First Love",
    "occasion": "Birthday for Mum",
    "description": "A mother and child embrace in a golden summer meadow at sunset.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "family",
    "tags": [
      "birthday",
      "mum"
    ],
    "embeddedGreeting": "Happy Birthday Mum",
    "embeddedSubline": "You are my first home, my forever love",
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, Mum. Thank you for everything you are and everything you do. I love you.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 150,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/mum-my-first-love/v2/card.mp4",
        "bytes": 10629269,
        "sha256": "864a9739259a5ce0fe616838a2362a4bf124ec2e2080106efea84bfff096a165"
      },
      "light": {
        "src": "/art/cards/video/mum-my-first-love/v2/card-light.mp4",
        "bytes": 863836,
        "sha256": "f475e50f19a1149d108441b2d6f5f2f8f8a962e321272518fb0b7a7aa6eae87d",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/mum-my-first-love/v2/poster.webp",
        "bytes": 60876,
        "sha256": "753f175037fe297819c8e4290342cb7b200673713c45420d07f26fd8e51c7d99",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "864a9739259a5ce0fe616838a2362a4bf124ec2e2080106efea84bfff096a165",
        "bytes": 10629269,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/mum-my-first-love/v2/share.jpg",
        "bytes": 73389,
        "sha256": "b8c007fc886ffd0a2167439389f1ca6cae840cc28df779913c948df2ac0a55b8",
        "width": 1200,
        "height": 630
      }
    }
  },
  "a-mothers-love": {
    "key": "a-mothers-love",
    "title": "A Mother's Love",
    "occasion": "Birthday for Mum",
    "description": "Rose petals, pearls and a golden heart locket in soft candlelight.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "family",
    "tags": [
      "birthday",
      "mum"
    ],
    "embeddedGreeting": "Happy Birthday, Beautiful Mum",
    "embeddedSubline": "Thank you for loving me through every chapter of life.",
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, Mum. Your love has been with me through every chapter. Have a beautiful day.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 160,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/a-mothers-love/v2/card.mp4",
        "bytes": 7728864,
        "sha256": "009275bc690009d925eebf92b1546e2fca36d6763948947def5c5c52f388d072"
      },
      "light": {
        "src": "/art/cards/video/a-mothers-love/v2/card-light.mp4",
        "bytes": 822214,
        "sha256": "0c3893dc85407f91868f761974cd0f20bbaa18e722f79d23a9f480460ae64b43",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/a-mothers-love/v2/poster.webp",
        "bytes": 63846,
        "sha256": "0f8b301b0e777c513787613d7c0ec6934b09dc8917ea62fab1f8c44bf242fd2d",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "009275bc690009d925eebf92b1546e2fca36d6763948947def5c5c52f388d072",
        "bytes": 7728864,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/a-mothers-love/v2/share.jpg",
        "bytes": 74363,
        "sha256": "7fad4ab07c414a0746f2566b16c0f848959817a45dd1f50b57a0628017ab0a05",
        "width": 1200,
        "height": 630
      }
    }
  },
  "dad-my-forever-hero": {
    "key": "dad-my-forever-hero",
    "title": "Dad, My Forever Hero",
    "occasion": "Birthday for Dad",
    "description": "A father carries his child on his shoulders towards a mountain sunrise.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "family",
    "tags": [
      "birthday",
      "dad"
    ],
    "embeddedGreeting": "Happy Birthday, Dad",
    "embeddedSubline": "My first hero. My forever inspiration.",
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, Dad. You'll always be my hero. Thank you for everything.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 170,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/dad-my-forever-hero/v2/card.mp4",
        "bytes": 6799864,
        "sha256": "47de69591debc90e32c2cb481b4d4383f8d796626e5de5222a6d3394c2f74e79"
      },
      "light": {
        "src": "/art/cards/video/dad-my-forever-hero/v2/card-light.mp4",
        "bytes": 729550,
        "sha256": "c0868f58f23ec3ed3ccd15f33e5b8cd29cef3f18eed413f21f0a315e2687fdcc",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/dad-my-forever-hero/v2/poster.webp",
        "bytes": 55874,
        "sha256": "e4988eec7032c1d4ead3466c0ed500dc251d6953bf14f577b4299f95a10780d4",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "47de69591debc90e32c2cb481b4d4383f8d796626e5de5222a6d3394c2f74e79",
        "bytes": 6799864,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/dad-my-forever-hero/v2/share.jpg",
        "bytes": 67744,
        "sha256": "80d8bd9949349675515ffdacfd699c500d76f0fc3bf57bf84fe7f58c086ebc81",
        "width": 1200,
        "height": 630
      }
    }
  },
  "timeless-love-for-dad": {
    "key": "timeless-love-for-dad",
    "title": "Timeless Love for Dad",
    "occasion": "Birthday for Dad",
    "description": "An antique pocket watch and compass on a leather journal, lit by a golden sunset.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "family",
    "tags": [
      "birthday",
      "dad"
    ],
    "embeddedGreeting": "Happy Birthday, Dad",
    "embeddedSubline": "Thank you for always showing me the way.",
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, Dad. Thank you for always showing me the way. Have a wonderful day.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 180,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/timeless-love-for-dad/v2/card.mp4",
        "bytes": 8987450,
        "sha256": "7f453538a807a56a47bd1102af58c7320131465829950e4c667917c30ba45ff8"
      },
      "light": {
        "src": "/art/cards/video/timeless-love-for-dad/v2/card-light.mp4",
        "bytes": 798621,
        "sha256": "6da5ebbe6fc6394c60f05a266a4b7e2c9c63382aee894b8e0294f7e04e210860",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/timeless-love-for-dad/v2/poster.webp",
        "bytes": 61134,
        "sha256": "7d3fcd3830bcead064b6b100057c08e0eddb2de4881a2bc16addd46fc29fe674",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "7f453538a807a56a47bd1102af58c7320131465829950e4c667917c30ba45ff8",
        "bytes": 8987450,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/timeless-love-for-dad/v2/share.jpg",
        "bytes": 71486,
        "sha256": "5fb044193aea727e3604ff7147f2499bf04837f50b8e87b5124f77da9afbd923",
        "width": 1200,
        "height": 630
      }
    }
  },
  "grandmas-warm-embrace": {
    "key": "grandmas-warm-embrace",
    "title": "Grandma's Warm Embrace",
    "occasion": "Birthday for Grandma",
    "description": "A sunlit cottage window, fresh flowers, a cup of tea and a glowing knitted heart.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "family",
    "tags": [
      "birthday",
      "grandma"
    ],
    "embeddedGreeting": "Happy Birthday, Grandma",
    "embeddedSubline": "Your love makes the world a little warmer.",
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, Grandma. Your love makes everything warmer. Sending you the biggest hug.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 190,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/grandmas-warm-embrace/v2/card.mp4",
        "bytes": 9318706,
        "sha256": "f6c45f21fb99c172f97292cd4440b1230fd00874bf2fc9ac017eb560247eeec5"
      },
      "light": {
        "src": "/art/cards/video/grandmas-warm-embrace/v2/card-light.mp4",
        "bytes": 794205,
        "sha256": "97a08fe7c888102217a9d55b5f8fa24bc41c828ca86756f537c095f05b7a9713",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/grandmas-warm-embrace/v2/poster.webp",
        "bytes": 73270,
        "sha256": "269b9d2970a0baf83f7dcc6251ffff439a73131b72fd12156bfea19d693fac5a",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "f6c45f21fb99c172f97292cd4440b1230fd00874bf2fc9ac017eb560247eeec5",
        "bytes": 9318706,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/grandmas-warm-embrace/v2/share.jpg",
        "bytes": 84517,
        "sha256": "0ced1f574dd0b546e3bc1c0d11f4f0f39031bdeaa65c0b7e8841a7eb6b83da92",
        "width": 1200,
        "height": 630
      }
    }
  },
  "grandpas-golden-memories": {
    "key": "grandpas-golden-memories",
    "title": "Grandpa's Golden Memories",
    "occasion": "Birthday for Grandpa",
    "description": "Grandpa and grandchild fishing together on a jetty at sunset.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "family",
    "tags": [
      "birthday",
      "grandpa"
    ],
    "embeddedGreeting": "Happy Birthday, Grandpa",
    "embeddedSubline": "The little moments with you are my greatest treasures.",
    "embeddedYear": null,
    "defaultMessage": "Happy birthday, Grandpa. The little moments with you are my greatest treasures.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 200,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/grandpas-golden-memories/v2/card.mp4",
        "bytes": 7574734,
        "sha256": "2f2556b6cdfb7f976ab91cff2177784d66fc210286de87114217b8944cc7e284"
      },
      "light": {
        "src": "/art/cards/video/grandpas-golden-memories/v2/card-light.mp4",
        "bytes": 741227,
        "sha256": "8b86ea5bcc368c0ee0b77dd0df2682e997905c589888cc6b99886584b5eb567f",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/grandpas-golden-memories/v2/poster.webp",
        "bytes": 51140,
        "sha256": "8b499e34062b9424660bf488c10280058dc15417bbd7ebbc8f4323621af5ea30",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "2f2556b6cdfb7f976ab91cff2177784d66fc210286de87114217b8944cc7e284",
        "bytes": 7574734,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/grandpas-golden-memories/v2/share.jpg",
        "bytes": 68045,
        "sha256": "781265da1a4cfb7753beca3c1a89c2d27e1848464e7ad48e0caf85fc0d94f4a8",
        "width": 1200,
        "height": 630
      }
    }
  },
  "midnight-magic": {
    "key": "midnight-magic",
    "title": "Midnight Magic: New Year 2027",
    "occasion": "New Year 2027",
    "description": "Fireworks over a glittering harbour city at midnight. Made for New Year 2027: the year is part of the video.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "new-year",
    "tags": [
      "new-year",
      "2027",
      "fireworks"
    ],
    "embeddedGreeting": "Happy New Year 2027!",
    "embeddedSubline": null,
    "embeddedYear": 2027,
    "defaultMessage": "Happy New Year! Wishing you joy, health and every happiness in 2027.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": {
      "availableUntil": "2027-01-31"
    },
    "order": 210,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/midnight-magic/v2/card.mp4",
        "bytes": 13247646,
        "sha256": "b87bd25bd6bb970464ab1338917fcd2fd96f96c9f84233cf11e5aa18ee8c7ed9"
      },
      "light": {
        "src": "/art/cards/video/midnight-magic/v2/card-light.mp4",
        "bytes": 869171,
        "sha256": "3686a10ff87100b359710568111a4e648316689b47b927f3373c347265460d11",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/midnight-magic/v2/poster.webp",
        "bytes": 86568,
        "sha256": "2408cff383be8d3cb5a6993f8b65a4b4d9d7acaf625fde1eaee4cab568591aaf",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "b87bd25bd6bb970464ab1338917fcd2fd96f96c9f84233cf11e5aa18ee8c7ed9",
        "bytes": 13247646,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/midnight-magic/v2/share.jpg",
        "bytes": 91605,
        "sha256": "841a312da6535e067e346afca23ffa6f96f9e461d6e17597917ba709245e8361",
        "width": 1200,
        "height": 630
      }
    }
  },
  "beautiful-new-beginning": {
    "key": "beautiful-new-beginning",
    "title": "A Beautiful New Beginning",
    "occasion": "New Year",
    "description": "An ornate golden door opens onto waterfalls, butterflies and a new dawn.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "new-year",
    "tags": [
      "new-year"
    ],
    "embeddedGreeting": "Happy New Year",
    "embeddedSubline": "New dreams. New hopes. Beautiful beginnings.",
    "embeddedYear": null,
    "defaultMessage": "Happy New Year! May the year ahead be full of new dreams and beautiful beginnings.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 220,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/beautiful-new-beginning/v2/card.mp4",
        "bytes": 9658621,
        "sha256": "d003a2214000a3d5f46f441683322b2a15832fc79e39e2d9a85ea3e5f990ea3c"
      },
      "light": {
        "src": "/art/cards/video/beautiful-new-beginning/v2/card-light.mp4",
        "bytes": 812095,
        "sha256": "eec2c32ee97f9d6d454b51c3e4f967cd3d1839c4f5cbe53bd23b1659a3fde96b",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/beautiful-new-beginning/v2/poster.webp",
        "bytes": 65838,
        "sha256": "82935d48f3c1b29cc4adf0f7e2a9d6ed20439231a572a7affdce3c324388be93",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "d003a2214000a3d5f46f441683322b2a15832fc79e39e2d9a85ea3e5f990ea3c",
        "bytes": 9658621,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/beautiful-new-beginning/v2/share.jpg",
        "bytes": 81165,
        "sha256": "75e9b4579f959fef5df4cdb5e1e8e4677b64b87a8414203cbe9c9634cfb90a67",
        "width": 1200,
        "height": 630
      }
    }
  },
  "journey-into-tomorrow": {
    "key": "journey-into-tomorrow",
    "title": "Journey into Tomorrow",
    "occasion": "New Year",
    "description": "A trail of light races through the galaxy to welcome the year ahead.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "new-year",
    "tags": [
      "new-year",
      "space"
    ],
    "embeddedGreeting": "Happy New Year",
    "embeddedSubline": "Your next beautiful chapter begins now.",
    "embeddedYear": null,
    "defaultMessage": "Happy New Year! Here's to your next beautiful chapter.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 230,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/journey-into-tomorrow/v2/card.mp4",
        "bytes": 8885596,
        "sha256": "8f9e335788e7b0612663c730390c44d0d70efe3d0785c0d18d68c0051c9e7853"
      },
      "light": {
        "src": "/art/cards/video/journey-into-tomorrow/v2/card-light.mp4",
        "bytes": 762725,
        "sha256": "a448ea1a1e3356c401d8839bcde860f150047965da8f4b1eaa2b42bef8c7f4b2",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/journey-into-tomorrow/v2/poster.webp",
        "bytes": 65236,
        "sha256": "38eb2fb2813b7491fa5b0d4b3f573de8eb73f41ce520254a9a6f07749c135772",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "8f9e335788e7b0612663c730390c44d0d70efe3d0785c0d18d68c0051c9e7853",
        "bytes": 8885596,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/journey-into-tomorrow/v2/share.jpg",
        "bytes": 78490,
        "sha256": "92fad6d75633296ef0906d7f82c241f2fe0e710e2043b80b2944becc4eb8ee6c",
        "width": 1200,
        "height": 630
      }
    }
  },
  "another-beautiful-year": {
    "key": "another-beautiful-year",
    "title": "Another Beautiful Year",
    "occasion": "Anniversary",
    "description": "Red roses, candlelight and velvet for a love that keeps growing.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "anniversary",
    "tags": [
      "anniversary",
      "love",
      "roses"
    ],
    "embeddedGreeting": "Happy Anniversary",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Happy anniversary. Here's to another beautiful year together, and all the ones still to come.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 240,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/another-beautiful-year/v2/card.mp4",
        "bytes": 11513707,
        "sha256": "b667fef0d4fe4ebd4edea68f475f8253b07b3346ba66e3c99137e15b8b385ef7"
      },
      "light": {
        "src": "/art/cards/video/another-beautiful-year/v2/card-light.mp4",
        "bytes": 836306,
        "sha256": "e492693c5f79331dd8faa5a390131bf6b3ba60f40f5735e8c45a401e89501d93",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/another-beautiful-year/v2/poster.webp",
        "bytes": 79082,
        "sha256": "2069ab707359475287c66eb59fd394586a6e548aa9621b78a525450059224871",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "b667fef0d4fe4ebd4edea68f475f8253b07b3346ba66e3c99137e15b8b385ef7",
        "bytes": 11513707,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/another-beautiful-year/v2/share.jpg",
        "bytes": 89880,
        "sha256": "06369a18fc24b8f04584302bd08d713931e5ea290b7142487ba50b6b96b2d48d",
        "width": 1200,
        "height": 630
      }
    }
  },
  "you-did-it": {
    "key": "you-did-it",
    "title": "You Did It!",
    "occasion": "Congratulations",
    "description": "A golden trophy takes centre stage under spotlights and confetti.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "congratulations",
    "tags": [
      "congratulations",
      "achievement"
    ],
    "embeddedGreeting": "Congratulations! You Did It!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Congratulations! All your hard work paid off. I'm so proud of you.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 250,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/you-did-it/v2/card.mp4",
        "bytes": 11278444,
        "sha256": "b270bd2d56d9030d9349e06c3ce185ad30d8e6b7d1b0ca42d7b09c022e5de7f6"
      },
      "light": {
        "src": "/art/cards/video/you-did-it/v2/card-light.mp4",
        "bytes": 911374,
        "sha256": "63e64ed8f97dd73cceff1d286ae53a09cb55324e078a5932bc0378c0c94a06d8",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/you-did-it/v2/poster.webp",
        "bytes": 79952,
        "sha256": "282942e846907e3e92b8649fe81a7c7240b66c476bb9d6d5fbed2f16fe3425ce",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "b270bd2d56d9030d9349e06c3ce185ad30d8e6b7d1b0ca42d7b09c022e5de7f6",
        "bytes": 11278444,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/you-did-it/v2/share.jpg",
        "bytes": 91183,
        "sha256": "ecf374cd434feef2f167e481538f3426fd4c46e2e0a787a6541286d0aa44bdca",
        "width": 1200,
        "height": 630
      }
    }
  },
  "sending-you-sunshine": {
    "key": "sending-you-sunshine",
    "title": "Sending You Sunshine",
    "occasion": "Get Well Soon",
    "description": "A teddy bear brings a sunflower through a meadow full of light.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "get-well-soon",
    "tags": [
      "get-well-soon",
      "teddy",
      "sunflower"
    ],
    "embeddedGreeting": "Sending You Sunshine",
    "embeddedSubline": "Get Well Soon",
    "embeddedYear": null,
    "defaultMessage": "Sending you sunshine and a big hug. Get well soon, and take good care of yourself.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 260,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/sending-you-sunshine/v2/card.mp4",
        "bytes": 11449008,
        "sha256": "edee27b79eefabfec699c8a62fd593662ff48880c004de8c6fb51d68ae9c50e1"
      },
      "light": {
        "src": "/art/cards/video/sending-you-sunshine/v2/card-light.mp4",
        "bytes": 886886,
        "sha256": "06a00089c0b2550fe6568dc5e4f1e04c49867da5d986ed7cce20cb8a1b1c5e74",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/sending-you-sunshine/v2/poster.webp",
        "bytes": 70036,
        "sha256": "c5dbc93d802a770c3c5450fb8a259c5a404f89ceb40735fbedf05379a75239e8",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "edee27b79eefabfec699c8a62fd593662ff48880c004de8c6fb51d68ae9c50e1",
        "bytes": 11449008,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/sending-you-sunshine/v2/share.jpg",
        "bytes": 82875,
        "sha256": "01b947be3b94f128b863de76d503b47a947be7c5aaade59313f177472f9f2553",
        "width": 1200,
        "height": 630
      }
    }
  },
  "hug-across-the-distance": {
    "key": "hug-across-the-distance",
    "title": "A Hug Across the Distance",
    "occasion": "Thinking of You",
    "description": "Two teddy bears run across a golden field into a big warm hug.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "thinking-of-you",
    "tags": [
      "thinking-of-you",
      "hug",
      "teddy"
    ],
    "embeddedGreeting": "Sending You a Hug",
    "embeddedSubline": "No distance is greater than love.",
    "embeddedYear": null,
    "defaultMessage": "Thinking of you and sending the biggest hug across the miles.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 270,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/hug-across-the-distance/v2/card.mp4",
        "bytes": 8562028,
        "sha256": "967f3a8284c48d5369e24be48c924e081a56b5b6720c33571de6c82b85be416c"
      },
      "light": {
        "src": "/art/cards/video/hug-across-the-distance/v2/card-light.mp4",
        "bytes": 864360,
        "sha256": "56100caa8eeba1eb8b89fac8bbe9b5529f309650807986c0ccccae3a3ff72875",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/hug-across-the-distance/v2/poster.webp",
        "bytes": 71406,
        "sha256": "08d49f066fbdc3c2fba56fe8bd8412941a00d5d9212f0ecf83c5ca27d469e92b",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "967f3a8284c48d5369e24be48c924e081a56b5b6720c33571de6c82b85be416c",
        "bytes": 8562028,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/hug-across-the-distance/v2/share.jpg",
        "bytes": 82260,
        "sha256": "a68357c413c652f10740638173fa74308380edb7887f11fd6eaf133297e9fd3c",
        "width": 1200,
        "height": 630
      }
    }
  },
  "brighter-days-ahead": {
    "key": "brighter-days-ahead",
    "title": "Brighter Days Ahead",
    "occasion": "Encouragement",
    "description": "A flower breaks through dry earth and a meadow blooms towards the sunrise.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "encouragement",
    "tags": [
      "encouragement",
      "hope"
    ],
    "embeddedGreeting": "You've Got This",
    "embeddedSubline": "Brighter days are ahead",
    "embeddedYear": null,
    "defaultMessage": "You've got this. I believe in you, and brighter days are ahead.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 280,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/brighter-days-ahead/v2/card.mp4",
        "bytes": 8622649,
        "sha256": "a3751fdac2682de7d3e44e4507ac6579d8b43e478a17853525548eb4da17802d"
      },
      "light": {
        "src": "/art/cards/video/brighter-days-ahead/v2/card-light.mp4",
        "bytes": 869413,
        "sha256": "937cc2ef71e7ecdefd0dd774d9c12cd7608777536ff9071263fe2efdf5a9d8b0",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/brighter-days-ahead/v2/poster.webp",
        "bytes": 65586,
        "sha256": "7a90c081f3b43e350111f692dd868365d24af0eabc79955fec7d137d4afae1f5",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "a3751fdac2682de7d3e44e4507ac6579d8b43e478a17853525548eb4da17802d",
        "bytes": 8622649,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/brighter-days-ahead/v2/share.jpg",
        "bytes": 77841,
        "sha256": "31ade91f9a8f9240f7b58a62384f4084e3dbf7d451a2e88e54ec8246330d3067",
        "width": 1200,
        "height": 630
      }
    }
  },
  "santas-magical-journey": {
    "key": "santas-magical-journey",
    "title": "Santa's Magical Journey",
    "occasion": "Christmas",
    "description": "Santa's sleigh flies past a full moon over a snowy village.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "santa"
    ],
    "embeddedGreeting": "Merry Christmas!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas! Wishing you a magical festive season full of joy and wonder.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 290,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/santas-magical-journey/v2/card.mp4",
        "bytes": 9581731,
        "sha256": "f6b3f7dfb724e897a47c0b8582522c6fb714bf6b4b0f11aaf8e67d14f642ab87"
      },
      "light": {
        "src": "/art/cards/video/santas-magical-journey/v2/card-light.mp4",
        "bytes": 875625,
        "sha256": "7fc8d6b97e886e74947c15dd765579d121c6576fae46f9dfdc42be71d542642d",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/santas-magical-journey/v2/poster.webp",
        "bytes": 61020,
        "sha256": "309dc1b95d3a350575628e399e42d044e430d2347bf5c03492ebb27ca6c8a2c5",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "f6b3f7dfb724e897a47c0b8582522c6fb714bf6b4b0f11aaf8e67d14f642ab87",
        "bytes": 9581731,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/santas-magical-journey/v2/share.jpg",
        "bytes": 77165,
        "sha256": "e404c4807337a3998fa606078955a0144567660980bc5c977dc290c0d3947707",
        "width": 1200,
        "height": 630
      }
    }
  },
  "christmas-tree-sparkle": {
    "key": "christmas-tree-sparkle",
    "title": "Christmas Tree Sparkle",
    "occasion": "Christmas",
    "description": "A golden ribbon spirals around a glowing tree beside a crackling fire.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "tree"
    ],
    "embeddedGreeting": "Merry Christmas",
    "embeddedSubline": "May your Christmas sparkle with love and joy.",
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas! May your Christmas sparkle with love and joy.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 300,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/christmas-tree-sparkle/v2/card.mp4",
        "bytes": 11662167,
        "sha256": "614b995fb1f66547f1d831758d8b6d6941172e6e96c0ec6119ede4d4b361b8ac"
      },
      "light": {
        "src": "/art/cards/video/christmas-tree-sparkle/v2/card-light.mp4",
        "bytes": 866422,
        "sha256": "8564b3030dd7961442b69c0f527fb7cea7fb40decc817db4b4c43d764a4a4570",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/christmas-tree-sparkle/v2/poster.webp",
        "bytes": 72106,
        "sha256": "5488418c5e4b18ff6fdf35439a768a2a34cfc7360c487dfac7bd3b2b062dd253",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "614b995fb1f66547f1d831758d8b6d6941172e6e96c0ec6119ede4d4b361b8ac",
        "bytes": 11662167,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/christmas-tree-sparkle/v2/share.jpg",
        "bytes": 80797,
        "sha256": "0179bb3640adcb03a818461f1588172c1b6320b798819b66ecd8ff1d19533c90",
        "width": 1200,
        "height": 630
      }
    }
  },
  "christmas-teddy-surprise": {
    "key": "christmas-teddy-surprise",
    "title": "Christmas Teddy Surprise",
    "occasion": "Christmas",
    "description": "A teddy bear bursts out of a Christmas present with candy canes and snowflakes.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "teddy"
    ],
    "embeddedGreeting": "Have a Beary Merry Christmas!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Have a beary merry Christmas! Sending you warm hugs and festive cheer.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 310,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/christmas-teddy-surprise/v2/card.mp4",
        "bytes": 11034026,
        "sha256": "612edbf8026837a89ef9c346a80db8c0434c64ad71a2558654e7f003926eae3d"
      },
      "light": {
        "src": "/art/cards/video/christmas-teddy-surprise/v2/card-light.mp4",
        "bytes": 884914,
        "sha256": "d90c3be00d25ba364c9b6f1fd0cb1402a58d76be47f8e35c0070f9e5ee5e4d76",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/christmas-teddy-surprise/v2/poster.webp",
        "bytes": 77524,
        "sha256": "5a022560038be928c0ea0bbd7512ab639f27a9062e6a68274b032261241e98c4",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "612edbf8026837a89ef9c346a80db8c0434c64ad71a2558654e7f003926eae3d",
        "bytes": 11034026,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/christmas-teddy-surprise/v2/share.jpg",
        "bytes": 89860,
        "sha256": "6107010d8efc405d460db214f669e97f426fd5b4d2f20697a28af806b62554f7",
        "width": 1200,
        "height": 630
      }
    }
  },
  "little-snowmans-christmas": {
    "key": "little-snowmans-christmas",
    "title": "The Little Snowman's Christmas",
    "occasion": "Christmas",
    "description": "A cheerful snowman waves from a snowy forest clearing.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "snowman"
    ],
    "embeddedGreeting": "Merry Christmas!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas! Wishing you a snowy, cosy and happy holiday.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 320,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/little-snowmans-christmas/v2/card.mp4",
        "bytes": 9022778,
        "sha256": "0ce4e8b9c0f214552bc23b7e5d3c571a7ab94cc2611b826b7764e1927f0a65b2"
      },
      "light": {
        "src": "/art/cards/video/little-snowmans-christmas/v2/card-light.mp4",
        "bytes": 858016,
        "sha256": "f9523b60262148d7c3eaebc3d92465e4cfa30b34dfa1a79641dfd9f87da8fe16",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/little-snowmans-christmas/v2/poster.webp",
        "bytes": 65736,
        "sha256": "813f2d0ec88532c1b4f0b183ffdb22e801fbc3d181d868055ea5cc6382e1fff3",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "0ce4e8b9c0f214552bc23b7e5d3c571a7ab94cc2611b826b7764e1927f0a65b2",
        "bytes": 9022778,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/little-snowmans-christmas/v2/share.jpg",
        "bytes": 78880,
        "sha256": "8444d3cd7bb473e1018398d8a3f43c5f05d1d928137d7785e85fe2a5bc789ffb",
        "width": 1200,
        "height": 630
      }
    }
  },
  "christmas-with-mum": {
    "key": "christmas-with-mum",
    "title": "Christmas With Mum",
    "occasion": "Christmas for Mum",
    "description": "A mother and child hang a golden bauble and share a hug by the fire.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "family",
      "mum"
    ],
    "embeddedGreeting": "Merry Christmas, Mum",
    "embeddedSubline": "You are the magic that makes Christmas feel like home.",
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas, Mum. You make every Christmas feel like home. Love you.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 330,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/christmas-with-mum/v2/card.mp4",
        "bytes": 9206321,
        "sha256": "46ea1ff6025ef81b6bab4cbb4350012e2d2094255abe8ee4564628418a0d59f3"
      },
      "light": {
        "src": "/art/cards/video/christmas-with-mum/v2/card-light.mp4",
        "bytes": 813524,
        "sha256": "3cee3379c341ccd901e8f6484c5be3992309ebd005971340de5252bf0e5b88d7",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/christmas-with-mum/v2/poster.webp",
        "bytes": 55838,
        "sha256": "697c865d148a4f4346b04287c04a2c123d2314d9f91b410adf49e808512f4796",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "46ea1ff6025ef81b6bab4cbb4350012e2d2094255abe8ee4564628418a0d59f3",
        "bytes": 9206321,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/christmas-with-mum/v2/share.jpg",
        "bytes": 69237,
        "sha256": "49a9cce3338f9343f8675139f9b921708533758ea1862993bd0ecb212e353172",
        "width": 1200,
        "height": 630
      }
    }
  },
  "christmas-with-dad": {
    "key": "christmas-with-dad",
    "title": "Christmas With Dad",
    "occasion": "Christmas for Dad",
    "description": "Dad and child walk hand in hand through a snowy village to a giant tree.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "family",
      "dad"
    ],
    "embeddedGreeting": "Merry Christmas, Dad",
    "embeddedSubline": "Thank you for making every Christmas a beautiful memory.",
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas, Dad. Thank you for making every Christmas a beautiful memory.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 340,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/christmas-with-dad/v2/card.mp4",
        "bytes": 9340504,
        "sha256": "38b443f2f123a5a9088875a73ab77b203b462352c8c18a9eedc1490cb2729d05"
      },
      "light": {
        "src": "/art/cards/video/christmas-with-dad/v2/card-light.mp4",
        "bytes": 862885,
        "sha256": "39b52fd8ff4e733c2863112fcbe81b5b2008a67538bdaade3a06b0e611b9441f",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/christmas-with-dad/v2/poster.webp",
        "bytes": 67852,
        "sha256": "24bef0989570acf888ca2f3616eb70ae9974b01b95e6c530400aebc3fbd8f819",
        "width": 480,
        "height": 840,
        "atSec": 5.2
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "38b443f2f123a5a9088875a73ab77b203b462352c8c18a9eedc1490cb2729d05",
        "bytes": 9340504,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/christmas-with-dad/v2/share.jpg",
        "bytes": 80852,
        "sha256": "50d1b42b36e24540cf956338c93777009fdece574969decb0bd68de5d08d6cd0",
        "width": 1200,
        "height": 630
      }
    }
  },
  "home-for-christmas": {
    "key": "home-for-christmas",
    "title": "Home for Christmas",
    "occasion": "Christmas",
    "description": "A snowy forest path leads to a cabin glowing with Christmas lights.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "home"
    ],
    "embeddedGreeting": "Merry Christmas",
    "embeddedSubline": "No matter how far apart we are, Christmas brings our hearts home.",
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas. No matter how far apart we are, you're always close to my heart.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 350,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/home-for-christmas/v2/card.mp4",
        "bytes": 11358025,
        "sha256": "dcaaee8e090cb0e4c49081b6024106477d67dd537b79c08fdf512a0eddfb47dd"
      },
      "light": {
        "src": "/art/cards/video/home-for-christmas/v2/card-light.mp4",
        "bytes": 847467,
        "sha256": "83c9080984736c269391da201f77fe23eb351d4a9449dd2ca521be9ad1f8d8b6",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/home-for-christmas/v2/poster.webp",
        "bytes": 80266,
        "sha256": "be7b6c5c6b310bbd91f55b4dc9a10d643d98ac6fd2f05f02b55ef927f50a1cb7",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "dcaaee8e090cb0e4c49081b6024106477d67dd537b79c08fdf512a0eddfb47dd",
        "bytes": 11358025,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/home-for-christmas/v2/share.jpg",
        "bytes": 85687,
        "sha256": "a856359fd6863f4cbd8eff98ad3d53e8d0beaf466d6705b03a181372d1f44f11",
        "width": 1200,
        "height": 630
      }
    }
  },
  "christmas-wish-factory": {
    "key": "christmas-wish-factory",
    "title": "The Christmas Wish Factory",
    "occasion": "Christmas",
    "description": "Santa and his elves wave from a toy workshop full of presents.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "santa",
      "elves"
    ],
    "embeddedGreeting": "Christmas Wishes Coming Your Way!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Christmas wishes coming your way! Have a wonderful, merry Christmas.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 360,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/christmas-wish-factory/v2/card.mp4",
        "bytes": 11724433,
        "sha256": "e7608b6cd932c483ac0a65ed9da963e7e0a511f41b78c78b25c4c375bb7699ac"
      },
      "light": {
        "src": "/art/cards/video/christmas-wish-factory/v2/card-light.mp4",
        "bytes": 884312,
        "sha256": "5a8902f85fd8506e2131e08211dac87fdcbb64b91575c2c73b43cdfa9bad855b",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/christmas-wish-factory/v2/poster.webp",
        "bytes": 82980,
        "sha256": "2dbaa251c0d58f4f154045c9c8ebf083da95bc090e74ba06a95baa058bd6dd66",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "e7608b6cd932c483ac0a65ed9da963e7e0a511f41b78c78b25c4c375bb7699ac",
        "bytes": 11724433,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/christmas-wish-factory/v2/share.jpg",
        "bytes": 93994,
        "sha256": "049dea964e97ac46026f71b0420feb93d346df6ba51386e167558205721683ed",
        "width": 1200,
        "height": 630
      }
    }
  },
  "christmas-love-story": {
    "key": "christmas-love-story",
    "title": "A Christmas Love Story",
    "occasion": "Christmas · Love",
    "description": "Two crystal hearts meet among red roses, gold baubles and candlelight.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "love"
    ],
    "embeddedGreeting": "Merry Christmas, My Love",
    "embeddedSubline": "You are the most beautiful gift in my life.",
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas, my love. You are the best gift of all.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 370,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/christmas-love-story/v2/card.mp4",
        "bytes": 8024591,
        "sha256": "a012c3866d586fab512981baadbd696eeaf1ad0e0bfb930d993ffff6d900353a"
      },
      "light": {
        "src": "/art/cards/video/christmas-love-story/v2/card-light.mp4",
        "bytes": 866174,
        "sha256": "a1c6e1e9e5326a418bb1bcd10c7fcf688b8d1cc50feac0bc4cd2d8ffa2c79d7e",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/christmas-love-story/v2/poster.webp",
        "bytes": 57910,
        "sha256": "aaa793f2df623e00cccdd3c232f1bf2dfc1f8c5a43c992dec4e1a60bb0add30b",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "a012c3866d586fab512981baadbd696eeaf1ad0e0bfb930d993ffff6d900353a",
        "bytes": 8024591,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/christmas-love-story/v2/share.jpg",
        "bytes": 74399,
        "sha256": "b8c18c9f1121716bf4b43e7a7a83f54a47b2a52f35ae1c089acc057dce0861cd",
        "width": 1200,
        "height": 630
      }
    }
  },
  "australian-christmas": {
    "key": "australian-christmas",
    "title": "An Australian Christmas",
    "occasion": "Christmas",
    "description": "A koala in a Santa hat and a kangaroo watch fireworks on a summer beach.",
    "format": "video",
    "entitlement": "STANDARD",
    "category": "christmas",
    "tags": [
      "christmas",
      "australia",
      "beach"
    ],
    "embeddedGreeting": "Merry Christmas from Down Under!",
    "embeddedSubline": null,
    "embeddedYear": null,
    "defaultMessage": "Merry Christmas from Down Under! Wishing you sunshine, joy and a very happy holiday.",
    "status": "available",
    "holdReason": null,
    "rights": {
      "status": "verified",
      "note": "Verified 16 Dec 2026 (COMMERCIAL-USE-EVIDENCE.md): owner-confirmed paid Leonardo.Ai subscription, own AI-generated reference images and generated soundtrack; Paid Generation owned by the user (ToS 4 Dec 2026, cl. 8.3); frame review found no third-party marks or real persons; served files keep the Leonardo C2PA content credentials (5.2(i)). Owner approved commercial publication."
    },
    "season": null,
    "order": 380,
    "addedOn": "2026-12-16",
    "asset": {
      "version": 2,
      "profile": "leonardo-original-unmodified-c2pa-v1",
      "video": {
        "src": "/art/cards/video/australian-christmas/v2/card.mp4",
        "bytes": 10664068,
        "sha256": "e7f128fb29c2ae3a825f88caef2457f4f2834358bc7d884c062ef6476fef2591"
      },
      "light": {
        "src": "/art/cards/video/australian-christmas/v2/card-light.mp4",
        "bytes": 883083,
        "sha256": "6df6b30b1ee0a735483d3236bb97edf02019ffd8635a42e263a03f4657625b0a",
        "width": 480,
        "height": 840,
        "profile": "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1"
      },
      "poster": {
        "src": "/art/cards/video/australian-christmas/v2/poster.webp",
        "bytes": 78698,
        "sha256": "ba6364e1e9945ba45ad9b5f2054c11ba262579cd83ef551198df8d8a41389383",
        "width": 480,
        "height": 840,
        "atSec": 6.3
      },
      "durationSec": 6.583,
      "width": 768,
      "height": 1344,
      "hasAudio": true,
      "source": {
        "sha256": "e7f128fb29c2ae3a825f88caef2457f4f2834358bc7d884c062ef6476fef2591",
        "bytes": 10664068,
        "provenance": "Leonardo.Ai paid subscription, C2PA-signed. Full file: unmodified original with its content credentials; light file and poster carry them forward (parent ingredient)"
      },
      "share": {
        "src": "/art/cards/video/australian-christmas/v2/share.jpg",
        "bytes": 91968,
        "sha256": "715e7e2fa2b678ca261ec39c8f160510b7ce315865da1813a7e81b4f05bd4947",
        "width": 1200,
        "height": 630
      }
    }
  },
};
