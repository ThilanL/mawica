/**
 * Standard video cards (docs/standard-video-cards): registry, STANDARD classification, availability (held cards, season, rights
 * gate), catalogue filters, soundtrack rule and the import workflow's pure logic. No database.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALL_TEMPLATE_KEYS, MEDIA_TEMPLATE_KEYS, RENDERABLE_TEMPLATE_KEYS, PREMIUM_TEMPLATE_KEYS, TEMPLATE_KEYS, getTemplate, isAnyTemplateKey, isPremiumTemplateKey,
  isVideoTemplateKey, templateAllowsMedia, templateTier,
} from "@/modules/templates/registry";
import { VIDEO_TEMPLATE_KEYS, videoCardData } from "@/modules/templates/video-catalogue.data";
import type { VideoCardData } from "@/modules/templates/video-types";
import {
  TemplateUnavailableError, allowsUnverifiedMedia, assertTemplatePublishable, availabilityContext, selectableVideoKeys, templateAvailability,
} from "@/modules/templates/availability";
import { browseCatalogue, matchesFilter, videoCardFilters, visibleFilters } from "@/modules/templates/catalogue";
import { MUSIC_NONE, defaultMusicForTemplate, resolveEffectiveMusic } from "@/modules/music/catalogue";
import { createCardSchema } from "@/modules/cards/schema";
import { SCHEDULING_GATES } from "@/modules/scheduling/flags";
import {
  ENCODE_PROFILE, derivedManifest, embeddedC2pa, metadataFromIntake, planImport, renderCatalogueModule, validateIntakeCard, validateProbe, type Intake, type IntakeCard, validateOriginal,
} from "@/modules/video-cards/import-core";

const all = Object.values(videoCardData) as VideoCardData[];
const HELD = ["birthday-superhero", "birthday-grand-prix"];
const dev = availabilityContext(new Date("2026-12-16T00:00:00Z"), { NODE_ENV: "test" });
const prod = availabilityContext(new Date("2026-12-16T00:00:00Z"), { NODE_ENV: "production", MAWICA_DEPLOY_ENV: "production" });

describe("registry: existing eight templates are unchanged", () => {
  it("keeps the six standard scene cards and two premium cards exactly", () => {
    expect([...TEMPLATE_KEYS]).toEqual(["snow-globe", "christmas-tree", "special-gift", "warm-wishes", "new-year-2027", "new-year-celebration"]);
    expect([...PREMIUM_TEMPLATE_KEYS]).toEqual(["lumis-wish", "lumis-wish-cinema"]);
    for (const k of TEMPLATE_KEYS) expect(templateTier(k)).toBe("STANDARD");
    for (const k of PREMIUM_TEMPLATE_KEYS) expect(templateTier(k)).toBe("PREMIUM");
    expect(getTemplate("christmas-tree").title).toBe("Magical Christmas Tree"); // the existing card keeps its name
    expect([...MEDIA_TEMPLATE_KEYS]).toEqual(["lumis-wish-cinema"]);
  });
  it("scene and premium cards are always available, in every build", () => {
    for (const k of [...TEMPLATE_KEYS, ...PREMIUM_TEMPLATE_KEYS]) {
      expect(templateAvailability(k, prod)).toEqual({ ok: true });
      expect(templateAvailability(k, dev)).toEqual({ ok: true });
    }
  });
});

describe("registry: video cards", () => {
  it("registers all 38 unique creative concepts once, with unique keys that never collide with other templates", () => {
    expect(VIDEO_TEMPLATE_KEYS).toHaveLength(38);
    expect(ALL_TEMPLATE_KEYS).toHaveLength(8); // the existing cards' list is unchanged
    expect(new Set(RENDERABLE_TEMPLATE_KEYS).size).toBe(RENDERABLE_TEMPLATE_KEYS.length);
    expect(RENDERABLE_TEMPLATE_KEYS).toHaveLength(46);
    for (const k of VIDEO_TEMPLATE_KEYS) {
      expect(k.length).toBeLessThanOrEqual(40); // Card.templateKey is VarChar(40)
      expect((TEMPLATE_KEYS as readonly string[]).includes(k) || isPremiumTemplateKey(k)).toBe(false);
      expect(isVideoTemplateKey(k) && isAnyTemplateKey(k)).toBe(true);
      expect(videoCardData[k].key).toBe(k);
    }
    expect(new Set(all.map((v) => v.asset.source.sha256)).size).toBe(38); // one card per unique source video
  });

  it("every registered video card resolves to STANDARD on the server and is never premium or photo-capable", () => {
    for (const k of VIDEO_TEMPLATE_KEYS) {
      expect(templateTier(k)).toBe("STANDARD");
      expect(isPremiumTemplateKey(k)).toBe(false);
      expect(templateAllowsMedia(k)).toBe(false);
      expect(videoCardData[k].entitlement).toBe("STANDARD");
      expect(videoCardData[k].format).toBe("video");
    }
  });

  it("holds exactly the two owner-held cards, with reasons, and nothing else", () => {
    expect(all.filter((v) => v.status === "held").map((v) => v.key).sort()).toEqual([...HELD].sort());
    for (const k of HELD) expect(videoCardData[k as keyof typeof videoCardData].holdReason).toBeTruthy();
    expect(videoCardData["birthday-grand-prix"].holdReason).toMatch(/oobo/);
    expect(all.filter((v) => v.status === "available")).toHaveLength(36);
  });

  it("records the approved naming and classification decisions", () => {
    const tree = videoCardData["christmas-tree-sparkle"];
    expect(tree.title).toBe("Christmas Tree Sparkle");
    const dino = videoCardData["dino-birthday-adventure"];
    expect(dino.title).toBe("My First ROAR-some Birthday");
    expect(dino.tags).toEqual(expect.arrayContaining(["birthday", "dinosaur", "first-birthday"]));
    expect(dino.category).toBe("kids");
    const nye = videoCardData["midnight-magic"];
    expect(nye.embeddedYear).toBe(2027);
    expect(nye.title).toMatch(/2027/);
    expect(nye.season?.availableUntil).toBe("2027-01-31");
    // Birthday Beyond the Stars uses the smaller alternate B (no NASA insignia, flag patch or age candle), not A.
    const stars = videoCardData["birthday-beyond-the-stars"].asset.source;
    expect(stars).toMatchObject({ sha256: "c4315ba72ee0ee768468c62ce6167470b9fd54a149771b7723a08712e812d8d3", bytes: 8600971 });
    // Christmas With Mum: one card for the byte-identical pair.
    expect(videoCardData["christmas-with-mum"].asset.source.sha256).toBe("46ea1ff6025ef81b6bab4cbb4350012e2d2094255abe8ee4564628418a0d59f3");
    expect(all.some((v) => v.asset.source.sha256 === "5a16ced05d2059fd00e5fb3006984d9e9fc55a476412cdd1a00f0f1fabd37462")).toBe(false);
  });

  it("records rights as verified for the 36 available cards (evidence filed 16 Dec 2026) and unverified for the two held cards", () => {
    for (const v of all) {
      if (v.status === "held") {
        expect(v.rights.status).toBe("unverified");
        expect(v.rights.note).toMatch(/C2PA is provenance, not proof of rights/);
      } else {
        expect(v.rights.status).toBe("verified");
        expect(v.rights.note).toMatch(/^Verified 16 Dec 2026 \(COMMERCIAL-USE-EVIDENCE\.md\)/);
        expect(v.rights.note).toMatch(/C2PA content credentials \(5\.2\(i\)\)/);
      }
    }
  });

  it("getTemplate exposes the greeting that is part of the video and a default message", () => {
    const t = getTemplate("you-did-it");
    expect(t.greeting).toBe("Congratulations! You Did It!");
    expect(t.defaultMessage.length).toBeGreaterThan(0);
    expect(t.defaultMessage.length).toBeLessThanOrEqual(500);
  });
});

describe("availability: held cards, season windows and the rights gate", () => {
  it("held cards are never selectable or publishable, even when the key is sent directly", () => {
    for (const k of HELD) {
      expect(templateAvailability(k, dev)).toEqual({ ok: false, reason: "HELD" });
      expect(() => assertTemplatePublishable(k, dev)).toThrow(TemplateUnavailableError);
    }
    expect(selectableVideoKeys(dev)).toHaveLength(36);
    for (const k of HELD) expect(selectableVideoKeys(dev)).not.toContain(k);
  });

  it("the schema still accepts every renderable key, so the server guard (not the client) decides availability", () => {
    const base = { recipientName: "A", senderName: "B", message: "Hi", musicTrackId: MUSIC_NONE };
    expect(createCardSchema.safeParse({ ...base, templateKey: "make-a-wish" }).success).toBe(true);
    expect(createCardSchema.safeParse({ ...base, templateKey: "birthday-superhero" }).success).toBe(true);
    expect(createCardSchema.safeParse({ ...base, templateKey: "not-a-card" }).success).toBe(false);
  });

  it("a year-specific card leaves the catalogue after its season", () => {
    const before = availabilityContext(new Date("2027-01-31T23:00:00Z"), { NODE_ENV: "test" });
    const after = availabilityContext(new Date("2027-02-01T00:00:00Z"), { NODE_ENV: "test" });
    expect(templateAvailability("midnight-magic", before).ok).toBe(true);
    expect(templateAvailability("midnight-magic", after)).toEqual({ ok: false, reason: "OUT_OF_SEASON" });
    expect(templateAvailability("beautiful-new-beginning", after).ok).toBe(true); // evergreen New Year cards stay
    expect(templateAvailability("santas-magical-journey", availabilityContext(new Date("2031-12-01T00:00:00Z"), { NODE_ENV: "test" })).ok).toBe(true); // Christmas is reusable every year
  });

  it("public builds fail closed on unverified rights; local, test and the staging build may preview", () => {
    expect(allowsUnverifiedMedia({ NODE_ENV: "development" })).toBe(true);
    expect(allowsUnverifiedMedia({ NODE_ENV: "test" })).toBe(true);
    expect(allowsUnverifiedMedia({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "staging" })).toBe(true);
    expect(allowsUnverifiedMedia({ NODE_ENV: "production" })).toBe(false); // production image build (no deploy env)
    expect(allowsUnverifiedMedia({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "production" })).toBe(false); // production container
    // The local preview switch only works for a localhost site URL, never a real deployment.
    expect(allowsUnverifiedMedia({ NODE_ENV: "production", MAWICA_PREVIEW_UNVERIFIED_MEDIA: "1", NEXT_PUBLIC_SITE_URL: "http://localhost:3100" })).toBe(true);
    expect(allowsUnverifiedMedia({ NODE_ENV: "production", MAWICA_PREVIEW_UNVERIFIED_MEDIA: "1", NEXT_PUBLIC_SITE_URL: "https://mawica.com" })).toBe(false);
    expect(allowsUnverifiedMedia({ NODE_ENV: "production", MAWICA_DEPLOY_ENV: "production", MAWICA_PREVIEW_UNVERIFIED_MEDIA: "1", NEXT_PUBLIC_SITE_URL: "http://localhost:3000" })).toBe(false);
    expect(selectableVideoKeys(prod)).toHaveLength(36);
    expect(templateAvailability("make-a-wish", prod)).toEqual({ ok: true });
    // the gate itself is unchanged: an unverified card is refused by public builds and allowed for preview
    const card = videoCardData["make-a-wish"] as { rights: VideoCardData["rights"] };
    const orig = card.rights;
    try {
      card.rights = { status: "unverified", note: "test" };
      expect(templateAvailability("make-a-wish", prod)).toEqual({ ok: false, reason: "RIGHTS_UNVERIFIED" });
      expect(templateAvailability("make-a-wish", dev)).toEqual({ ok: true });
    } finally {
      card.rights = orig;
    }
  });

  it("an unknown key is refused", () => {
    expect(templateAvailability("nope", dev)).toEqual({ ok: false, reason: "UNKNOWN" });
  });
});

describe("catalogue browsing and filters", () => {
  const entries = browseCatalogue(dev);
  it("lists the six scene cards and the 36 selectable video cards (42 standard; 44 with the two premium tiles)", () => {
    expect(entries.filter((e) => e.kind === "scene")).toHaveLength(6);
    expect(entries.filter((e) => e.kind === "video")).toHaveLength(36);
    expect(visibleFilters(entries, PREMIUM_TEMPLATE_KEYS.length)[0]).toEqual({ id: "all", label: "All Cards", count: 44 });
  });
  it("offers only filters that have cards, in the approved order, with correct counts", () => {
    const f = visibleFilters(entries);
    expect(f.map((x) => x.id)).toEqual(["all", "birthday", "kids", "family", "christmas", "new-year", "anniversary", "congratulations", "get-well-soon", "thinking-of-you", "encouragement"]);
    const count = (id: string) => f.find((x) => x.id === id)?.count;
    expect(count("christmas")).toBe(4 + 10);
    expect(count("new-year")).toBe(2 + 3);
    expect(count("birthday")).toBe(2 + 5 + 5 + 6); // general + kids + animals + family (held cards excluded)
    expect(count("kids")).toBe(10);
    expect(count("family")).toBe(6 + 2); // family birthdays + Christmas with Mum / Dad
    for (const id of ["anniversary", "congratulations", "get-well-soon", "thinking-of-you", "encouragement"]) expect(count(id)).toBe(1);
    expect(f.find((x) => x.id === "new-baby")).toBeUndefined();
    expect(f.find((x) => x.id === "thank-you")).toBeUndefined();
  });
  it("filters match on category and tags", () => {
    expect(videoCardFilters(videoCardData["christmas-with-mum"])).toEqual(["family", "christmas"]);
    expect(videoCardFilters(videoCardData["panda-party"])).toEqual(["birthday", "kids"]);
    const christmas = entries.filter((e) => matchesFilter(e, "christmas")).map((e) => e.key);
    expect(christmas).toContain("snow-globe");
    expect(christmas).toContain("australian-christmas");
    expect(christmas).not.toContain("make-a-wish");
  });
  it("public builds show the scene cards and the 36 rights-verified video cards, exactly as previews do", () => {
    expect(browseCatalogue(prod).map((e) => e.key)).toEqual(browseCatalogue(dev).map((e) => e.key));
    expect(browseCatalogue(prod).map((e) => e.key)).toEqual(expect.arrayContaining([...TEMPLATE_KEYS]));
  });
});

describe("soundtrack: the music picker is off for video cards only", () => {
  it("video cards default to none and never resolve a separate track", () => {
    for (const k of VIDEO_TEMPLATE_KEYS) {
      expect(defaultMusicForTemplate(k)).toBe(MUSIC_NONE);
      expect(resolveEffectiveMusic("rise-and-shine", k).track).toBeNull();
      expect(resolveEffectiveMusic(null, k).track).toBeNull();
    }
  });
  it("scene cards keep their music behaviour", () => {
    expect(defaultMusicForTemplate("snow-globe")).toBe("snowlight-on-the-sleigh-path");
    expect(resolveEffectiveMusic("rise-and-shine", "snow-globe").trackId).toBe("rise-and-shine");
    expect(resolveEffectiveMusic(null, "snow-globe").source).toBe("historical-christmas");
  });
  it("scheduling stays disabled", () => {
    expect(SCHEDULING_GATES.newSchedules).toBe(false);
  });
});

describe("import workflow (pure)", () => {
  const sha = (c: string) => c.repeat(64);
  const card = (over: Partial<IntakeCard> = {}): IntakeCard => ({
    source: "a.mp4", key: "test-card", title: "Test", occasion: "Birthday", description: "A test.", category: "birthday", tags: ["birthday"],
    embeddedGreeting: "Happy Birthday", defaultMessage: "Hi", posterAtSec: 6, ...over,
  });
  const intake = (cards: IntakeCard[]): Intake => ({ schema: "mawica.video-card-intake/1", batch: "t", addedOn: "2026-12-16", provenance: "test", cards });
  const reserved = new Set<string>([...TEMPLATE_KEYS, ...PREMIUM_TEMPLATE_KEYS]);

  it("validates keys, categories, tags, seasons and held reasons", () => {
    expect(validateIntakeCard(card(), reserved)).toEqual([]);
    expect(validateIntakeCard(card({ key: "Bad Key" }), reserved).join()).toMatch(/kebab-case/);
    expect(validateIntakeCard(card({ key: "snow-globe" }), reserved).join()).toMatch(/non-video card/);
    expect(validateIntakeCard(card({ key: "x".repeat(41) }), reserved).join()).toMatch(/40/);
    expect(validateIntakeCard(card({ category: "weddings" }), reserved).join()).toMatch(/category/);
    expect(validateIntakeCard(card({ tags: ["Birthday"] }), reserved).join()).toMatch(/tags/);
    expect(validateIntakeCard(card({ status: "held" }), reserved).join()).toMatch(/holdReason/);
    expect(validateIntakeCard(card({ embeddedYear: 2028 }), reserved).join()).toMatch(/not evergreen/);
    expect(validateIntakeCard(card({ season: { availableUntil: "31/01/2028" } }), reserved).join()).toMatch(/YYYY-MM-DD/);
    expect(validateIntakeCard(card({ defaultMessage: "x".repeat(501) }), reserved).join()).toMatch(/500/);
  });

  it("requires each batch to record where its videos came from", () => {
    expect(planImport({ intake: { ...intake([card()]), provenance: "" }, existing: {}, reserved, sources: new Map() }).errors.join()).toMatch(/provenance is required/);
  });

  it("validates probes: short portrait clips only", () => {
    const ok = { durationSec: 6.58, width: 768, height: 1344, videoCodec: "h264", pixFmt: "yuv420p", fps: 24, hasAudio: true, audioCodec: "aac" };
    expect(validateProbe("k", ok, 6)).toEqual([]);
    expect(validateProbe("k", { ...ok, width: 1920, height: 1080 }, 6).join()).toMatch(/portrait/);
    expect(validateProbe("k", { ...ok, durationSec: 90 }, 6).join()).toMatch(/2–30/);
    expect(validateProbe("k", ok, 7).join()).toMatch(/after the end/);
  });

  it("rejects duplicate assets, duplicate keys, conflicting keys and checksum drift", () => {
    const one = new Map([["a.mp4", { sha256: sha("a"), bytes: 1 }], ["b.mp4", { sha256: sha("a"), bytes: 1 }]]);
    expect(planImport({ intake: intake([card(), card({ key: "other", source: "b.mp4" })]), existing: {}, reserved, sources: one }).errors.join()).toMatch(/identical video/);
    const two = new Map([["a.mp4", { sha256: sha("a"), bytes: 1 }], ["b.mp4", { sha256: sha("b"), bytes: 1 }]]);
    expect(planImport({ intake: intake([card(), card({ source: "b.mp4" })]), existing: {}, reserved, sources: two }).errors.join()).toMatch(/duplicate key/);
    expect(planImport({ intake: intake([card({ sourceSha256: sha("c") })]), existing: {}, reserved, sources: two }).errors.join()).toMatch(/checksum differs/);
    expect(planImport({ intake: intake([card({ source: "missing.mp4" })]), existing: {}, reserved, sources: two }).errors.join()).toMatch(/not found/);
    // The same video already catalogued under another key.
    const existing = { "make-a-wish": videoCardData["make-a-wish"] };
    const same = new Map([["a.mp4", { sha256: videoCardData["make-a-wish"].asset.source.sha256, bytes: 1 }]]);
    expect(planImport({ intake: intake([card()]), existing, reserved, sources: same }).errors.join()).toMatch(/already catalogued as make-a-wish/);
  });

  it("is idempotent against the committed catalogue and detects metadata and version changes", () => {
    const real = JSON.parse(readFileSync("docs/standard-video-cards/intake/2026-12-16-collection.json", "utf8")) as Intake;
    const sources = new Map(real.cards.map((c) => [c.source, { sha256: c.sourceSha256 as string, bytes: 1 }]));
    const p = planImport({ intake: real, existing: videoCardData, reserved, sources });
    expect(p.errors).toEqual([]);
    expect(p.actions.every((a) => a.kind === "unchanged")).toBe(true);
    expect(p.actions).toHaveLength(38);
    // Changing copy is a metadata update; a new poster frame or a new source is a new asset version (never an overwrite).
    const renamed = { ...real, cards: real.cards.map((c) => (c.key === "panda-party" ? { ...c, title: "Panda Party!" } : c)) };
    const pv = videoCardData["panda-party"].asset.version;
    expect(planImport({ intake: renamed, existing: videoCardData, reserved, sources }).actions.find((a) => a.key === "panda-party")).toEqual({ kind: "metadata", key: "panda-party", version: pv, fields: ["title"] });
    const reposter = { ...real, cards: real.cards.map((c) => (c.key === "panda-party" ? { ...c, posterAtSec: 3 } : c)) };
    expect(planImport({ intake: reposter, existing: videoCardData, reserved, sources }).actions.find((a) => a.key === "panda-party")).toMatchObject({ kind: "new-version", version: pv + 1 });
    const resourced = new Map(sources);
    const panda = real.cards.find((c) => c.key === "panda-party")!;
    resourced.set(panda.source, { sha256: sha("f"), bytes: 1 });
    const replaced = { ...real, cards: real.cards.map((c) => (c.key === "panda-party" ? { ...c, sourceSha256: sha("f") } : c)) };
    expect(planImport({ intake: replaced, existing: videoCardData, reserved, sources: resourced }).actions.find((a) => a.key === "panda-party")).toMatchObject({ kind: "new-version", version: pv + 1, reason: "replacement source video" });
  });

  it("new cards default to STANDARD, available and rights-unverified", () => {
    const m = metadataFromIntake(card(), "2026-12-16");
    expect(m).toMatchObject({ entitlement: "STANDARD", format: "video", status: "available", rights: { status: "unverified" } });
  });

  it("the committed catalogue file is exactly what the generator produces (no hand drift in the generated shape)", () => {
    expect(renderCatalogueModule(all)).toBe(readFileSync("src/modules/templates/video-catalogue.data.ts", "utf8"));
    expect(renderCatalogueModule([...all].reverse())).toBe(renderCatalogueModule(all)); // deterministic
    // held cards keep their earlier record (their media is outside the repository and is never re-imported)
    for (const v of all) if (v.status !== "held") expect(v.asset.profile).toBe(ENCODE_PROFILE);
  });

  it("held cards are never re-imported: no new version (no media written) even when the profile changes; a new held card is refused", () => {
    const h = all.find((v) => v.status === "held")!;
    const intake = JSON.parse(readFileSync("docs/standard-video-cards/intake/2026-12-16-collection.json", "utf8")) as Intake;
    const c = intake.cards.find((x) => x.key === h.key)!;
    const one = { ...intake, cards: [c] };
    const sources = new Map([[c.source, { sha256: h.asset.source.sha256, bytes: h.asset.source.bytes }]]);
    expect(planImport({ intake: one, existing: { [h.key]: { ...h, asset: { ...h.asset, profile: "anything-else" } } }, reserved: new Set(), sources }).actions)
      .toEqual([{ kind: "unchanged", key: h.key, version: h.asset.version }]);
    expect(planImport({ intake: one, existing: {}, reserved: new Set(), sources }).errors.join(" ")).toMatch(/held card is not imported/);
  });

  it("an original is served only if it is web-playable, fast start and carries Leonardo content credentials", () => {
    const pr = { durationSec: 6.6, width: 768, height: 1344, videoCodec: "h264", pixFmt: "yuv420p", fps: 24, hasAudio: true, audioCodec: "aac" };
    const box = (type: string, body: Uint8Array) => { const b = Buffer.alloc(8 + body.length); b.writeUInt32BE(b.length); b.write(type, 4, "latin1"); Buffer.from(body).copy(b, 8); return b; };
    const c2pa = box("uuid", Buffer.concat([Buffer.from("d8fec3d61b0e483c92975828877ec481", "hex"), Buffer.from("…Leonardo C2PA Signing…", "latin1")]));
    const good = Buffer.concat([box("ftyp", Buffer.alloc(8)), c2pa, box("moov", Buffer.alloc(16)), box("mdat", Buffer.alloc(32))]);
    expect(embeddedC2pa(good)).toEqual({ store: true, leonardo: true, mawica: false, fastStart: true });
    expect(validateOriginal("k", pr, good)).toEqual([]);
    const late = Buffer.concat([box("ftyp", Buffer.alloc(8)), c2pa, box("mdat", Buffer.alloc(32)), box("moov", Buffer.alloc(16))]);
    expect(validateOriginal("k", pr, late).join(" ")).toMatch(/not fast start/);
    const bare = Buffer.concat([box("ftyp", Buffer.alloc(8)), box("moov", Buffer.alloc(16)), box("mdat", Buffer.alloc(32))]);
    expect(validateOriginal("k", pr, bare).join(" ")).toMatch(/no Leonardo C2PA/);
    expect(validateOriginal("k", { ...pr, videoCodec: "hevc" }, good).join(" ")).toMatch(/not web-playable/);
  });

  it("derived files are signed with a Mawica manifest whose action says what was done (keys stay outside the repository)", () => {
    const m = derivedManifest("/keys/chain.pem", "/keys/key.pem", "light") as { sign_cert: string; private_key: string; assertions: { data: { actions: { action: string }[] } }[] };
    expect([m.sign_cert, m.private_key]).toEqual(["/keys/chain.pem", "/keys/key.pem"]);
    expect(m.assertions[0]!.data.actions[0]!.action).toBe("c2pa.transcoded");
    expect((derivedManifest("a", "b", "poster") as typeof m).assertions[0]!.data.actions[0]!.action).toBe("c2pa.edited");
  });
});
