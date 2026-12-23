import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import { FONT_FAMILIES, loadFonts } from "./fonts";
import { IMAGE_SIZE, type Plate } from "./artwork";

export const publicFile = (src: string) => path.join(process.cwd(), "public", src);

const escapeMarkup = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}\uFE0F\u20E3]/gu;

/**
 * The name as it can be drawn, or null. Emoji are left out (they stay in the title). If any other character has no glyph in the bundled
 * fonts the whole name is left out: a missing name is better than empty boxes.
 */
export function drawableName(name: string, has: (cp: number) => boolean): string | null {
  const s = name.replace(EMOJI, "").replace(/[\u200C\u200D]+(?=\s|$)|(?<=\s|^)[\u200C\u200D]+/gu, "").replace(/\s+/g, " ").trim();
  if (!s || !/[\p{L}\p{N}]/u.test(s)) return null;
  return [...s].every((c) => c === "\u200C" || c === "\u200D" || has(c.codePointAt(0)!)) ? s : null;
}

type Block = { data: Buffer; width: number; height: number };
async function line(s: string, colour: string, px: number, width: number): Promise<Block> {
  const { data, info } = await sharp({ text: { text: `<span foreground="${colour}" font_family="${FONT_FAMILIES}" weight="500" size="${px}pt">${escapeMarkup(s)}</span>`, width, dpi: 72, rgba: true, align: "left", wrap: "word-char", spacing: 0 } }).png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** The largest size at which the text fits the box, preferring one line, then unbroken words. Always ends: the smallest size is cut to the box. */
async function fit(s: string, colour: string, sizes: readonly number[], width: number, height: number): Promise<Block> {
  const probe = await line(s, colour, 40, 8000);
  const oneLine = Math.floor((40 * width * 0.98) / probe.width);
  const single = sizes.find((px) => px <= oneLine);
  // Over several lines: only sizes at which the longest word fits on a line, so no word is broken unless it is too long for the smallest size.
  const words = await line(s.split(/(?<=-)|\s+/u).filter(Boolean).join("\n"), colour, 40, 8000);
  const whole = sizes.filter((px) => px <= sizes[0]! * 0.8 && px <= Math.floor((40 * width * 0.98) / words.width));
  const tries = single && single >= sizes[0]! * 0.6 ? [single] : whole.length ? whole : sizes.slice(-2);
  let block: Block | null = null;
  for (const px of tries) { block = await line(s, colour, px, width); if (block.height <= height && block.width <= width) return block; }
  const w = Math.min(block!.width, width), h = Math.min(block!.height, height);
  return { data: await sharp(block!.data).extract({ left: 0, top: 0, width: w, height: h }).toBuffer(), width: w, height: h };
}

export type RenderInput = { plate: Plate; greeting: string; name: string; photo?: Buffer | null };

/** The photo the owner chose to show: re-encoded, so no metadata travels with it, in a plain ivory frame over the artwork. */
async function framed(photo: Buffer): Promise<{ input: Buffer; left: number; top: number }> {
  const size = 440, border = 14;
  const input = await sharp(photo, { limitInputPixels: 40_000_000, failOn: "error" }).rotate().resize(size, size, { fit: "cover", position: "attention" }).flatten({ background: "#fff8f0" })
    .extend({ top: border, bottom: border, left: border, right: border, background: "#fff8f0" }).png().toBuffer();
  return { input, left: 660, top: 81 };
}

/** Draws the greeting and the name on a plate. Local files only; nothing is ever fetched. */
export async function renderPreview(i: RenderInput): Promise<Buffer> {
  const has = await loadFonts();
  const { left, top, width, height } = i.plate.text;
  const name = drawableName(i.name, has);
  const greeting = await fit(name ? `${i.greeting},` : i.greeting, i.plate.accent, [64, 58, 52, 46, 40], width, 150);
  const gap = 22;
  const who = name ? await fit(`${name}!`, "#fff6e6", [104, 92, 80, 70, 60, 52, 44, 38, 32], width, height - greeting.height - gap) : null;
  const used = greeting.height + (who ? gap + who.height : 0);
  const y = top + Math.max(0, Math.round((height - used) / 2));
  const layers: OverlayOptions[] = [{ input: greeting.data, left, top: y }];
  if (who) layers.push({ input: who.data, left, top: y + greeting.height + gap });
  if (i.photo) layers.unshift(await framed(i.photo));
  const out = await sharp(await readFile(publicFile(i.plate.src))).composite(layers).removeAlpha().jpeg({ quality: 84, mozjpeg: true }).toBuffer({ resolveWithObject: true });
  if (out.info.width !== IMAGE_SIZE.width || out.info.height !== IMAGE_SIZE.height) throw new Error("preview has the wrong size");
  return out.data;
}
