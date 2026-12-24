import "server-only";
import { db } from "@/lib/db";
import { isHoloWishTemplateKey } from "@/modules/templates/registry";
import { HoloStorageError } from "./errors";
import { holowishViewerAllowed } from "./flags";
import type { PilotUser } from "./pilot-config";
import { isRenditionName, verifyManifest, type RenditionName, type VerifiedRendition } from "./manifest";
import { UUID_RE } from "./paths";
import type { ByteRange, HoloStore } from "./store";

/**
 * Same-origin authorised rendition delivery (HW4-B5). Every request is decided here, from the database, before any byte is read:
 *
 *   - only holo.mp4, holo-light.mp4, flat.mp4 and poster.webp, and only the key recorded for that rendition in the READY media's verified
 *     manifest (manifest.ts): a URL can never name a storage key, a raw upload, a scratch file or another attempt's output;
 *   - media that is not a READY HoloWish video, or whose manifest does not verify, does not exist as far as the caller can tell (404);
 *   - unattached media (the creator's preview): its owner only, until its unattached-media expiry;
 *   - attached media: only while its card is PUBLISHED, is a HoloWish card, and recipient playback is open. Then anyone with the link may
 *     watch, as with every Mawica card (production pilot: only the pilot account, until recipient sharing is separately switched on). Scheduled, cancelled and removed cards expose nothing, to anyone, including the owner;
 *   - deleted media (cancelled, expired, account deleted) has no row: 404.
 * Every refusal is the same 404, so a stranger learns nothing about whether an id exists.
 */
export type RenditionAccess = { rendition: VerifiedRendition; etag: string; audience: "owner-preview" | "published" };

export async function authoriseRendition(mediaId: string, name: string, viewer: (PilotUser & { id: string }) | null, now: Date = new Date()): Promise<RenditionAccess | null> {
  if (!UUID_RE.test(mediaId) || !isRenditionName(name)) return null;
  const m = await db.cardMedia.findUnique({
    where: { id: mediaId },
    select: {
      id: true, ownerId: true, kind: true, holoStatus: true, publishedAttemptId: true, renditions: true, sha256: true, byteSize: true, expiresAt: true,
      card: { select: { status: true, templateKey: true } },
    },
  });
  if (!m || m.kind !== "HOLO_VIDEO" || m.holoStatus !== "READY") return null;
  let audience: RenditionAccess["audience"];
  if (!m.card) {
    if (!viewer || viewer.id !== m.ownerId) return null;
    if (m.expiresAt && m.expiresAt.getTime() <= now.getTime()) return null;
    audience = "owner-preview";
  } else {
    if (m.card.status !== "PUBLISHED" || !isHoloWishTemplateKey(m.card.templateKey) || !holowishViewerAllowed(viewer, m.ownerId)) return null;
    audience = "published";
  }
  const manifest = verifyManifest(m);
  if (!manifest) return null;
  const rendition = manifest.renditions[name as RenditionName];
  return { rendition, etag: `"${rendition.sha256}"`, audience };
}

export type RangeRequest = { kind: "full" } | { kind: "partial"; range: ByteRange } | { kind: "unsatisfiable" };

/**
 * Parses a Range header against a known size (RFC 9110 section 14). Only ONE byte range is honoured; a multi-range or malformed header is
 * ignored (the full representation is served, as the RFC allows). Forms: "bytes=a-b", "bytes=a-", "bytes=-n".
 */
export function parseRange(header: string | null, size: number): RangeRequest {
  if (!header) return { kind: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return { kind: "full" };
  if (m[1] === "") {
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", range: { start: Math.max(0, size - n), end: size - 1 } };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: "full" };
  if (m[2] !== "" && Number(m[2]) < start) return { kind: "full" }; // syntactically invalid range: ignored
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", range: { start, end } };
}

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Disposition": "inline",
  "Referrer-Policy": "no-referrer",
  "Accept-Ranges": "bytes",
} as const;

const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
/** Generic 503: storage or authorisation unavailable. Same body for every cause, no detail. */
const unavailable = () => new Response("Service unavailable", { status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "30" } });

/**
 * Builds the HTTP response for an authorised rendition: 200 (whole), 206 (one range), 416 (unsatisfiable), 304 is never used (no-store).
 * If-Range with a different validator serves the whole file. The body is streamed from the store; nothing is buffered.
 */
export async function renditionResponse(
  request: Request,
  access: RenditionAccess,
  store: HoloStore | null,
  o: { head?: boolean } = {},
): Promise<Response> {
  const { rendition: r, etag } = access;
  const headers: Record<string, string> = { ...BASE_HEADERS, "Content-Type": r.contentType, ETag: etag };
  const ifRange = request.headers.get("if-range");
  const req = ifRange !== null && ifRange.trim() !== etag ? ({ kind: "full" } as const) : parseRange(request.headers.get("range"), r.bytes);
  if (req.kind === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${r.bytes}` } });
  const range = req.kind === "partial" ? req.range : { start: 0, end: r.bytes - 1 };
  const length = range.end - range.start + 1;
  const status = req.kind === "partial" ? 206 : 200;
  headers["Content-Length"] = String(length);
  if (status === 206) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${r.bytes}`;
  if (o.head) return new Response(null, { status, headers });
  if (!store) return unavailable();
  let body: ReadableStream<Uint8Array> | null;
  try {
    body = await store.readRange("published", r.key, range, { expectedSize: r.bytes, signal: request.signal });
  } catch (e) {
    if (e instanceof HoloStorageError && e.status === 409) {
      console.error("holowish rendition size mismatch"); // a stored object disagrees with its verified manifest: never served
      return notFound();
    }
    console.error("holowish rendition read failed");
    return unavailable();
  }
  if (!body) return notFound();
  return new Response(body, { status, headers });
}

export { notFound as renditionNotFound, unavailable as renditionUnavailable };
