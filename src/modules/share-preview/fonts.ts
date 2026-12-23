import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

/**
 * Fonts for names on preview pictures. The web container has none, so these open-licence (SIL OFL) files ship with the app
 * (next.config outputFileTracingIncludes). Order matters: Pango takes each character from the first family that has it.
 * On macOS sharp ignores bundled fonts and uses the system's, so letters look different there; Linux (CI, the container) uses these files.
 */
const FONTS = [
  ["Fraunces", "Fraunces-Italic.ttf"],
  ["Noto Serif Sinhala", "NotoSerifSinhala.ttf"],
  ["Noto Serif Tamil", "NotoSerifTamil.ttf"],
  ["Noto Serif Devanagari", "NotoSerifDevanagari.ttf"],
  ["Noto Sans Arabic", "NotoSansArabic.ttf"],
] as const;
const DIR = path.join(process.cwd(), "assets/share-fonts");
export const FONT_FAMILIES = FONTS.map(([family]) => family).join(", ");

/** Code points a TrueType file has glyphs for: the Unicode `cmap` subtable, format 4 or 12. */
export function cmapRanges(b: Buffer): [number, number][] {
  const tables = b.readUInt16BE(4);
  let cmap = -1;
  for (let i = 0; i < tables; i++) if (b.toString("latin1", 12 + i * 16, 16 + i * 16) === "cmap") cmap = b.readUInt32BE(12 + i * 16 + 8);
  if (cmap < 0) return [];
  const out: [number, number][] = [];
  for (let i = 0; i < b.readUInt16BE(cmap + 2); i++) {
    const at = cmap + b.readUInt32BE(cmap + 4 + i * 8 + 4), format = b.readUInt16BE(at);
    if (format === 12) {
      for (let g = 0; g < b.readUInt32BE(at + 12); g++) out.push([b.readUInt32BE(at + 16 + g * 12), b.readUInt32BE(at + 20 + g * 12)]);
    } else if (format === 4) {
      const x2 = b.readUInt16BE(at + 6);
      for (let s = 0; s < x2; s += 2) {
        const end = b.readUInt16BE(at + 14 + s), start = b.readUInt16BE(at + 16 + x2 + s);
        const delta = b.readUInt16BE(at + 16 + 2 * x2 + s), ro = at + 16 + 3 * x2 + s, range = b.readUInt16BE(ro);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          const raw = range ? b.readUInt16BE(ro + range + (c - start) * 2) : c;
          if (raw && ((raw + delta) & 0xffff)) { const last = out.at(-1); if (last && last[1] === c - 1) last[1] = c; else out.push([c, c]); }
        }
      }
    }
  }
  return out;
}

let ready: Promise<(cp: number) => boolean> | null = null;
/** Registers the fonts with Pango once per process and returns the test for "can this character be drawn?". */
export function loadFonts(): Promise<(cp: number) => boolean> {
  ready ??= (async () => {
    const covered = new Set<number>();
    for (const [family, file] of FONTS) {
      const fontfile = path.join(DIR, file);
      for (const [a, z] of cmapRanges(await readFile(fontfile))) for (let c = a; c <= z; c++) covered.add(c);
      await sharp({ text: { text: "a", font: family, fontfile } }).png().toBuffer();
    }
    return (cp: number) => covered.has(cp);
  })();
  ready.catch(() => { ready = null; }); // a failed load is tried again next time
  return ready;
}
