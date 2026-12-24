/**
 * Pure logic for the video card import workflow (scripts/video-cards.mts, docs/standard-video-cards/IMPORT-WORKFLOW.md).
 * No file system, no ffmpeg, no database: the script injects checksums and probe results, so all of this is unit-tested.
 *
 * The catalogue lives in code (src/modules/templates/video-catalogue.data.ts). Importing never touches the database and never
 * deletes or overwrites a referenced asset: a changed source or encoding profile becomes a new asset version.
 */
import { CATALOGUE_FILTER_IDS, RIGHTS_STATUSES, VIDEO_CARD_STATUSES, type VideoCardData } from "@/modules/templates/video-types";

/**
 * Provenance (Leonardo.Ai Terms of Service 5.2(i), 4 Dec 2026: C2PA content credentials must not be removed). The full-quality file
 * IS the Leonardo original, copied byte for byte, so its signed content credentials are intact. The light rendition and the poster
 * are derived, so each carries the original's credentials forward the C2PA way: a new manifest that names the original (with its
 * Leonardo-signed manifest) as its parent ingredient. Bump a profile when this changes (a new profile means new asset versions).
 */
export const ENCODE_PROFILE = "leonardo-original-unmodified-c2pa-v1";
/** Largest original accepted as the full-quality file (the Leonardo originals are 10.2–13.4 MB). */
export const ORIGINAL_MAX_BYTES = 14 * 1024 * 1024;
export const POSTER = { width: 480, height: 840, maxBytes: 150 * 1024 } as const;
/** The link-preview picture: 1200x630, the size messaging apps ask for. */
export const SHARE = { width: 1200, height: 630, maxBytes: 300 * 1024 } as const;
/** The light rendition (slow connections, Save-Data, catalogue previews). A changed profile is a new asset version. */
export const LIGHT_PROFILE = "h264-main-480x840-crf24-max900k-aac96-faststart-c2pa-parent-v1";
export const LIGHT = { width: 480, height: 840, maxBytes: 1_300_000 } as const;
export const KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const TAG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export type IntakeCard = {
  source: string;
  sourceSha256?: string;
  key: string;
  title: string;
  occasion: string;
  description: string;
  category: string;
  tags: string[];
  embeddedGreeting: string;
  embeddedSubline?: string | null;
  embeddedYear?: number | null;
  defaultMessage: string;
  posterAtSec: number;
  status?: string;
  holdReason?: string | null;
  rights?: { status: string; note: string };
  season?: { availableFrom?: string; availableUntil?: string } | null;
  order?: number;
  /** Set to rights "verified" only with filed evidence; defaults to unverified. */
  [extra: string]: unknown;
};

/** `provenance`: where this batch's videos came from (tool, signing, where the originals are kept). Recorded on every card's asset. */
export type Intake = { schema: string; batch: string; addedOn: string; provenance: string; cards: IntakeCard[]; excluded?: { source: string; reason: string }[] };

export type Probe = { durationSec: number; width: number; height: number; videoCodec: string; pixFmt: string; fps: number; hasAudio: boolean; audioCodec: string | null };

/** Keys that belong to the non-video registry (scene and premium cards). A video card may never reuse one. */
export type ReservedKeys = ReadonlySet<string>;

export function validateIntakeShape(x: unknown): string[] {
  const e: string[] = [];
  if (!x || typeof x !== "object") return ["intake is not an object"];
  const i = x as Partial<Intake>;
  if (i.schema !== "mawica.video-card-intake/1") e.push(`unsupported intake schema: ${String(i.schema)}`);
  if (typeof i.batch !== "string" || !i.batch) e.push("batch is required");
  if (typeof i.addedOn !== "string" || !DATE_RE.test(i.addedOn)) e.push("addedOn must be YYYY-MM-DD");
  if (typeof i.provenance !== "string" || !i.provenance.trim() || i.provenance.length > 200) e.push("provenance is required (where the videos came from, at most 200 characters)");
  if (!Array.isArray(i.cards) || i.cards.length === 0) e.push("cards must be a non-empty array");
  return e;
}

/** Field-level checks for one intake card. Returns human-readable problems (empty = valid). */
export function validateIntakeCard(c: IntakeCard, reserved: ReservedKeys): string[] {
  const p = (m: string) => `${c?.key ?? "?"}: ${m}`;
  const e: string[] = [];
  const str = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
  if (typeof c.key !== "string" || !KEY_RE.test(c.key) || c.key.length > 40) e.push(p("key must be lower-case kebab-case, at most 40 characters (Card.templateKey is VarChar(40))"));
  if (reserved.has(c.key)) e.push(p("key is already used by a non-video card template"));
  if (!str(c.source, 400)) e.push(p("source file name is required"));
  if (c.sourceSha256 !== undefined && !(typeof c.sourceSha256 === "string" && SHA_RE.test(c.sourceSha256))) e.push(p("sourceSha256 must be a lower-case SHA-256 hex digest"));
  if (!str(c.title, 60)) e.push(p("title is required (at most 60 characters)"));
  if (!str(c.occasion, 40)) e.push(p("occasion label is required (at most 40 characters)"));
  if (!str(c.description, 200)) e.push(p("description is required (at most 200 characters)"));
  if (!str(c.embeddedGreeting, 80)) e.push(p("embeddedGreeting is required: record the greeting text that is part of the video"));
  if (c.embeddedSubline != null && !str(c.embeddedSubline, 160)) e.push(p("embeddedSubline must be a short string or null"));
  if (!str(c.defaultMessage, 500)) e.push(p("defaultMessage is required (at most 500 characters, the card message limit)"));
  if (!(CATALOGUE_FILTER_IDS as readonly string[]).includes(c.category)) e.push(p(`category must be one of ${CATALOGUE_FILTER_IDS.join(", ")}`));
  if (!Array.isArray(c.tags) || c.tags.some((t) => typeof t !== "string" || !TAG_RE.test(t)) || new Set(c.tags).size !== c.tags.length) e.push(p("tags must be unique kebab-case strings"));
  if (typeof c.posterAtSec !== "number" || !(c.posterAtSec >= 0)) e.push(p("posterAtSec must be a number of seconds"));
  if (c.status !== undefined && !(VIDEO_CARD_STATUSES as readonly string[]).includes(c.status)) e.push(p(`status must be one of ${VIDEO_CARD_STATUSES.join(", ")}`));
  if ((c.status === "held" || c.status === "archived") && !str(c.holdReason, 400)) e.push(p("a held or archived card needs a holdReason"));
  if (c.rights !== undefined && (!(RIGHTS_STATUSES as readonly string[]).includes(c.rights?.status) || !str(c.rights?.note, 600))) e.push(p("rights needs a status (unverified | verified) and a note"));
  if (c.embeddedYear != null && !(Number.isInteger(c.embeddedYear) && c.embeddedYear >= 2000 && c.embeddedYear <= 2100)) e.push(p("embeddedYear must be a 4-digit year or null"));
  if (c.embeddedYear != null && !c.season?.availableUntil) e.push(p("a card with a year in the artwork needs season.availableUntil (it is not evergreen)"));
  for (const k of ["availableFrom", "availableUntil"] as const) {
    const v = c.season?.[k];
    if (v !== undefined && !(typeof v === "string" && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)))) e.push(p(`season.${k} must be YYYY-MM-DD`));
  }
  if (c.order !== undefined && !(Number.isInteger(c.order) && c.order >= 0)) e.push(p("order must be a non-negative integer"));
  return e;
}

/** Source media rules: a short portrait clip with a decodable video stream. Anything else is refused before encoding. */
export function validateProbe(key: string, pr: Probe, posterAtSec: number): string[] {
  const e: string[] = [];
  if (!(pr.durationSec >= 2 && pr.durationSec <= 30)) e.push(`${key}: duration ${pr.durationSec}s is outside 2–30 s`);
  if (!(pr.height > pr.width)) e.push(`${key}: video must be portrait (got ${pr.width}×${pr.height})`);
  if (pr.width < 480) e.push(`${key}: width ${pr.width} is below the 480 px poster width`);
  if (!pr.videoCodec) e.push(`${key}: no video stream`);
  if (!(pr.fps > 0 && pr.fps <= 60)) e.push(`${key}: frame rate ${pr.fps} is not supported`);
  if (posterAtSec > pr.durationSec) e.push(`${key}: posterAtSec ${posterAtSec} is after the end of the clip (${pr.durationSec}s)`);
  return e;
}

export type PlanAction =
  | { kind: "new"; key: string; version: number }
  | { kind: "unchanged"; key: string; version: number }
  | { kind: "metadata"; key: string; version: number; fields: string[] }
  | { kind: "new-version"; key: string; version: number; reason: string }
  /** Adds a missing light rendition to the current version folder (a new file only; nothing existing is rewritten). */
  | { kind: "rendition"; key: string; version: number };

export type Plan = { actions: PlanAction[]; errors: string[]; warnings: string[] };

/** Metadata fields an intake may change on an existing card without re-encoding (the asset block is never taken from intake). */
const META_FIELDS = ["title", "occasion", "description", "category", "tags", "embeddedGreeting", "embeddedSubline", "embeddedYear", "defaultMessage", "status", "holdReason", "rights", "season", "order"] as const;

/**
 * Decides what an import would do. Idempotent by construction: running the same intake against the catalogue it produced
 * yields only "unchanged" actions. Errors stop the whole import (nothing is written).
 */
export function planImport(args: {
  intake: Intake;
  existing: Readonly<Record<string, VideoCardData>>;
  reserved: ReservedKeys;
  /** sha256 + byte size of each source file, keyed by intake `source` (missing = file not found). */
  sources: ReadonlyMap<string, { sha256: string; bytes: number }>;
}): Plan {
  const { intake, existing, reserved, sources } = args;
  const errors = [...validateIntakeShape(intake)];
  const warnings: string[] = [];
  const actions: PlanAction[] = [];
  if (errors.length) return { actions, errors, warnings };

  const seenKeys = new Set<string>();
  const seenSha = new Map<string, string>();
  const existingBySha = new Map<string, string>();
  for (const v of Object.values(existing)) existingBySha.set(v.asset.source.sha256, v.key);

  for (const c of intake.cards) {
    errors.push(...validateIntakeCard(c, reserved));
    if (seenKeys.has(c.key)) errors.push(`${c.key}: duplicate key in this intake`);
    seenKeys.add(c.key);
    const src = sources.get(c.source);
    if (!src) { errors.push(`${c.key}: source file not found: ${c.source}`); continue; }
    if (c.sourceSha256 && c.sourceSha256 !== src.sha256) errors.push(`${c.key}: source checksum differs from the intake record (expected ${c.sourceSha256.slice(0, 12)}…, found ${src.sha256.slice(0, 12)}…)`);
    const dupIn = seenSha.get(src.sha256);
    if (dupIn) errors.push(`${c.key}: identical video (SHA-256) to ${dupIn} in this intake: import one card per unique asset`);
    seenSha.set(src.sha256, c.key);
    const owner = existingBySha.get(src.sha256);
    if (owner && owner !== c.key) errors.push(`${c.key}: identical video (SHA-256) is already catalogued as ${owner}`);

    const prev = existing[c.key];
    // Held cards' media never enters the repository: the import keeps their catalogue record and checksums but writes no files.
    if (c.status === "held") {
      if (!prev) { errors.push(`${c.key}: a held card is not imported (its media must stay outside the repository); import it once it is cleared`); continue; }
      const next = metadataFromIntake(c, intake.addedOn, prev);
      const changed = META_FIELDS.filter((f) => JSON.stringify(prev[f]) !== JSON.stringify(next[f]));
      actions.push(changed.length ? { kind: "metadata", key: c.key, version: prev.asset.version, fields: changed } : { kind: "unchanged", key: c.key, version: prev.asset.version });
      continue;
    }
    if (!prev) { actions.push({ kind: "new", key: c.key, version: 1 }); continue; }
    if (prev.asset.source.sha256 !== src.sha256 || prev.asset.profile !== ENCODE_PROFILE) {
      const reason = prev.asset.source.sha256 !== src.sha256 ? "replacement source video" : `encoding profile ${prev.asset.profile} → ${ENCODE_PROFILE}`;
      actions.push({ kind: "new-version", key: c.key, version: prev.asset.version + 1, reason });
      continue;
    }
    if (prev.asset.poster.atSec !== c.posterAtSec) { actions.push({ kind: "new-version", key: c.key, version: prev.asset.version + 1, reason: "new poster frame" }); continue; }
    if (prev.asset.light && prev.asset.light.profile !== LIGHT_PROFILE) {
      actions.push({ kind: "new-version", key: c.key, version: prev.asset.version + 1, reason: `light rendition profile ${prev.asset.light.profile} → ${LIGHT_PROFILE}` });
      continue;
    }
    if (!prev.asset.light) { actions.push({ kind: "rendition", key: c.key, version: prev.asset.version }); continue; }
    const next = metadataFromIntake(c, intake.addedOn, prev);
    const changed = META_FIELDS.filter((f) => JSON.stringify(prev[f]) !== JSON.stringify(next[f]));
    actions.push(changed.length ? { kind: "metadata", key: c.key, version: prev.asset.version, fields: changed } : { kind: "unchanged", key: c.key, version: prev.asset.version });
  }
  for (const v of Object.values(existing)) if (!seenKeys.has(v.key)) warnings.push(`${v.key}: in the catalogue but not in this intake (kept as it is; imports never delete cards)`);
  return { actions, errors, warnings };
}

/** Intake → catalogue metadata (everything except the asset block). New cards default to STANDARD, available, rights unverified. */
export function metadataFromIntake(c: IntakeCard, addedOn: string, prev?: VideoCardData): Omit<VideoCardData, "asset"> {
  return {
    key: c.key,
    title: c.title,
    occasion: c.occasion,
    description: c.description,
    format: "video",
    entitlement: "STANDARD",
    category: c.category as VideoCardData["category"],
    tags: [...c.tags],
    embeddedGreeting: c.embeddedGreeting,
    embeddedSubline: c.embeddedSubline ?? null,
    embeddedYear: c.embeddedYear ?? null,
    defaultMessage: c.defaultMessage,
    status: (c.status as VideoCardData["status"]) ?? "available",
    holdReason: c.holdReason ?? null,
    rights: c.rights ? { status: c.rights.status as VideoCardData["rights"]["status"], note: c.rights.note } : { status: "unverified", note: "Commercial-use rights not yet verified." },
    season: c.season ?? null,
    order: c.order ?? prev?.order ?? 1000,
    addedOn: prev?.addedOn ?? addedOn,
  };
}

export const assetDir = (key: string, version: number) => `/art/cards/video/${key}/v${version}`;

/** C2PA manifest store box in ISO BMFF (MP4): a top-level `uuid` box with this extended type. */
const C2PA_BMFF_UUID = "d8fec3d61b0e483c92975828877ec481";
/** Common names of the signing certificates in the chain of every served file. */
export const C2PA_SIGNERS = { leonardo: "Leonardo C2PA Signing", mawica: "Mawica C2PA Signing" } as const;

function topLevelBoxes(b: Uint8Array): { type: string; start: number; size: number }[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: { type: string; start: number; size: number }[] = [];
  let off = 0;
  while (off + 8 <= b.length && out.length < 64) {
    let size = dv.getUint32(off);
    if (size === 1) size = Number(dv.getBigUint64(off + 8));
    if (size === 0) size = b.length - off;
    if (size < 8) break;
    out.push({ type: String.fromCharCode(...b.subarray(off + 4, off + 8)), start: off, size });
    off += size;
  }
  return out;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const containsAscii = (b: Uint8Array, text: string) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).includes(text, 0, "latin1");

/** The JUMBF data of a JPEG: its APP11 segments ("JP"), joined in file order. Null when there is none. */
function jpegC2pa(b: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [];
  for (let i = 2; i + 4 <= b.length && b[i] === 0xff && b[i + 1] !== 0xda;) {
    const size = (b[i + 2]! << 8) | b[i + 3]!;
    if (size < 2) break;
    if (b[i + 1] === 0xeb && b[i + 4] === 0x4a && b[i + 5] === 0x50) {
      // CI (2), instance (2), packet number (4); every packet after the first repeats the 8-byte box header
      const packet = (b[i + 8]! << 24) | (b[i + 9]! << 16) | (b[i + 10]! << 8) | b[i + 11]!;
      parts.push(b.subarray(i + 12 + (packet > 1 ? 8 : 0), i + 2 + size));
    }
    i += 2 + size;
  }
  if (!parts.length) return null;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return containsAscii(out, "c2pa") ? out : null;
}

/**
 * Embedded C2PA content credentials, read structurally (no signature check: `npm run video-cards -- verify` validates them fully
 * with c2patool). Returns the manifest store's bytes (MP4 C2PA `uuid` box or WebP `C2PA` chunk) and which signers it names.
 */
export function embeddedC2pa(b: Uint8Array): { store: boolean; leonardo: boolean; mawica: boolean; fastStart: boolean | null } {
  let store: Uint8Array | null = null;
  let fastStart: boolean | null = null;
  if (String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let off = 12; off + 8 <= b.length; ) {
      const type = String.fromCharCode(...b.subarray(off, off + 4));
      const n = dv.getUint32(off + 4, true);
      if (type === "C2PA") { store = b.subarray(off + 8, off + 8 + n); break; }
      off += 8 + n + (n & 1);
    }
  } else {
    const boxes = topLevelBoxes(b);
    const types = boxes.map((x) => x.type);
    if (types.includes("moov") && types.includes("mdat")) fastStart = types.indexOf("moov") < types.indexOf("mdat");
    const u = boxes.find((x) => x.type === "uuid" && hex(b.subarray(x.start + 8, x.start + 24)) === C2PA_BMFF_UUID);
    if (u) store = b.subarray(u.start, u.start + u.size);
  }
  if (!store && b[0] === 0xff && b[1] === 0xd8) store = jpegC2pa(b);
  return { store: !!store, leonardo: !!store && containsAscii(store, C2PA_SIGNERS.leonardo), mawica: !!store && containsAscii(store, C2PA_SIGNERS.mawica), fastStart };
}

/** Checks an original before it is served as it is: web-playable, fast start, within size, Leonardo content credentials embedded. */
export function validateOriginal(key: string, pr: Probe, file: Uint8Array): string[] {
  const e: string[] = [];
  if (pr.videoCodec !== "h264" || pr.pixFmt !== "yuv420p") e.push(`${key}: original is ${pr.videoCodec}/${pr.pixFmt}, not web-playable H.264 4:2:0`);
  if (pr.hasAudio && pr.audioCodec !== "aac") e.push(`${key}: original soundtrack is ${pr.audioCodec}, not AAC`);
  if (file.length > ORIGINAL_MAX_BYTES) e.push(`${key}: original is ${file.length} bytes (limit ${ORIGINAL_MAX_BYTES})`);
  const c = embeddedC2pa(file);
  if (c.fastStart !== true) e.push(`${key}: original is not fast start (moov after mdat): it cannot be served unmodified`);
  if (!c.leonardo) e.push(`${key}: original carries no Leonardo C2PA content credentials`);
  return e;
}

/**
 * c2patool manifest definition for a derived file (light rendition, poster or link-preview picture). The original is passed as `--parent`, so its signed
 * manifest becomes this file's parent ingredient. Paths are to the signing key and certificate chain, kept outside the repository.
 */
export function derivedManifest(certChainPath: string, privateKeyPath: string, kind: "light" | "poster" | "share"): Record<string, unknown> {
  return {
    alg: "es256",
    private_key: privateKeyPath,
    sign_cert: certChainPath,
    claim_generator_info: [{ name: "Mawica video cards", version: "1.0.0" }],
    assertions: [{
      label: "c2pa.actions.v2",
      data: { actions: [kind === "light"
        ? { action: "c2pa.transcoded", softwareAgent: { name: "FFmpeg" }, description: "Smaller rendition of the original for slow connections" }
        : kind === "share"
          ? { action: "c2pa.edited", softwareAgent: { name: "FFmpeg" }, description: "Still frame of the original on a blurred copy of itself, with the Mawica logo, for link previews" }
          : { action: "c2pa.edited", softwareAgent: { name: "FFmpeg" }, description: "Still frame of the original, resized, for the card poster" }] },
    }],
  };
}

/** ffmpeg arguments for the light rendition: downscaled to 480×840 (same 4:7 aspect, never cropped), capped near 1 Mbps, fast start. */
export function lightEncodeArgs(input: string, output: string, hasAudio: boolean): string[] {
  return [
    "-v", "error", "-y", "-i", input,
    "-map", "0:v:0", ...(hasAudio ? ["-map", "0:a:0"] : []),
    "-vf", `scale=${LIGHT.width}:${LIGHT.height}:flags=lanczos`,
    "-c:v", "libx264", "-preset", "slow", "-crf", "24", "-maxrate", "900k", "-bufsize", "1800k", "-profile:v", "main", "-level:v", "3.1", "-pix_fmt", "yuv420p",
    ...(hasAudio ? ["-c:a", "aac", "-b:a", "96k"] : ["-an"]),
    "-map_metadata", "-1", "-movflags", "+faststart",
    output,
  ];
}

/** Deterministic TypeScript for the catalogue data module (same input → byte-identical output). */
export function renderCatalogueModule(entries: readonly VideoCardData[]): string {
  const sorted = [...entries].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
  const keys = sorted.map((e) => `  ${JSON.stringify(e.key)},`).join("\n");
  const body = sorted.map((e) => `  ${JSON.stringify(e.key)}: ${JSON.stringify(e, null, 2).replace(/\n/g, "\n  ")},`).join("\n");
  return `/**
 * STANDARD video card catalogue. Written by scripts/video-cards.mts (npm run video-cards -- apply); safe to edit by hand for
 * metadata (title, copy, status, rights, season, order), then run \`npm run video-cards -- verify\`. Asset blocks describe files under
 * public/art/cards/video/ and must match them (checked by tests/video-cards-assets.test.ts).
 * Every entry is STANDARD: the server tier comes from templateTier() in registry.ts. See docs/standard-video-cards/.
 */
import type { VideoCardData } from "./video-types";

export const VIDEO_TEMPLATE_KEYS = [
${keys}
] as const;

export type VideoTemplateKey = (typeof VIDEO_TEMPLATE_KEYS)[number];

export const videoCardData: Record<VideoTemplateKey, VideoCardData> = {
${body}
};
`;
}
