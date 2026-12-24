import "server-only";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { postgresMediaStore } from "@/modules/media/store";
import { servableVideoMediaPaths } from "@/modules/templates/availability";
import { isVideoTemplateKey } from "@/modules/templates/registry";
import { videoCardData } from "@/modules/templates/video-catalogue.data";
import type { VideoCardData } from "@/modules/templates/video-types";
import { ART_VERSION, PLATES, PRIVATE_IMAGE, SURPRISE_IMAGE } from "./artwork";
import { publicFile, renderPreview } from "./render";
import type { PublicSharePreview } from "./service";

export type PreviewImage = { data: Buffer; etag: string; /** False when a stand-in was sent because the server was busy or drawing failed. */ final: boolean };

/** Limits on drawing (pictures already drawn, and finished ones, are not counted): protects a half-CPU container. */
export const RENDER_LIMITS = { parallel: 1, waiting: 6, perMinute: 60, cached: 80 } as const;

const cache = new Map<string, Promise<Buffer>>();
let running = 0, windowStart = 0, started = 0;
const queue: (() => void)[] = [];

class BusyError extends Error {}
async function limited<T>(work: () => Promise<T>): Promise<T> {
  const now = Date.now();
  if (now - windowStart >= 60_000) { windowStart = now; started = 0; }
  if (started >= RENDER_LIMITS.perMinute || (running >= RENDER_LIMITS.parallel && queue.length >= RENDER_LIMITS.waiting)) throw new BusyError();
  started++;
  if (running >= RENDER_LIMITS.parallel) await new Promise<void>((go) => queue.push(go)); // the finishing job hands over its place
  else running++;
  try { return await work(); } finally { const next = queue.shift(); if (next) next(); else running--; }
}
/** Tests only. */
export function resetPreviewImages() { cache.clear(); windowStart = 0; started = 0; }

const etagOf = (b: Buffer | string) => `"${createHash("sha256").update(b).digest("base64url").slice(0, 27)}"`;
async function finished(src: string, final = true): Promise<PreviewImage> {
  const data = await readFile(publicFile(src));
  return { data, etag: etagOf(data), final };
}

/** The picture for a card that has settings and is published: the caller has already checked both. */
export async function previewImage(p: PublicSharePreview): Promise<PreviewImage> {
  if (p.mode === "SURPRISE") return finished(SURPRISE_IMAGE);
  if (p.mode !== "PERSONALISED") return finished(PRIVATE_IMAGE);
  if (isVideoTemplateKey(p.templateKey)) {
    // Sent byte for byte, so its content credentials stay intact, and only if this build may serve that card's media.
    const share = (videoCardData[p.templateKey] as VideoCardData).asset.share;
    return share && servableVideoMediaPaths().has(share.src) ? finished(share.src) : finished(PRIVATE_IMAGE);
  }
  const draw = p.copy.imageGreeting;
  if (!draw) return finished(PRIVATE_IMAGE);
  // Keyed by everything that is drawn, so a changed name, photo or artwork can never return an older picture.
  const key = createHash("sha256").update(JSON.stringify([ART_VERSION, p.templateKey, draw.greeting, draw.name, p.photo?.sha256 ?? null])).digest("base64url");
  const templateKey = p.templateKey, photo = p.photo;
  try {
    let job = cache.get(key);
    if (job) cache.delete(key); // re-inserted below: least recently used goes first
    else {
      job = limited(async () => renderPreview({ plate: PLATES[templateKey], ...draw, photo: photo ? await postgresMediaStore.get(photo.id) : null }));
      job.catch(() => cache.delete(key));
    }
    cache.set(key, job);
    if (cache.size > RENDER_LIMITS.cached) cache.delete(cache.keys().next().value!);
    return { data: await job, etag: `"${key.slice(0, 27)}"`, final: true };
  } catch (e) {
    if (!(e instanceof BusyError)) console.error("share preview drawing failed; sent the envelope"); // no slug or names in logs
    return finished(PRIVATE_IMAGE, false);
  }
}
