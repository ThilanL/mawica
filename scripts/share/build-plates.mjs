// Builds the 1200x630 artwork plates for sharing previews (public/art/share) from artwork already in the repository: the catalogue
// stills, the transparent snow globe, Lumi, and the envelope stills of render-envelope.mjs. No network, no browser. Re-run after changing any
// of them, then raise ART_VERSION in src/modules/share-preview/artwork.ts so messaging apps fetch the new picture.
//   node scripts/share/build-plates.mjs
// Video cards are not built here: their plates carry signed content credentials (npm run video-cards -- share).
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";

const OUT = "public/art/share", W = 1200, H = 630, CX = 880; // CX: centre of the subject; text lives left of it
mkdirSync(OUT, { recursive: true });
const svg = (body) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${body}</svg>`);

/** The official mark's own shape, in ivory for dark artwork. Never redrawn. */
async function mark() {
  const { data, info } = await sharp("public/brand/mawica-mark.png").resize({ width: 170 }).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  return sharp({ create: { width: info.width, height: info.height, channels: 3, background: "#fff8f0" } }).joinChannel(data, { raw: { width: info.width, height: info.height, channels: info.channels } }).png().toBuffer();
}
const logo = await mark();

/** A 16:10 still moved to the right; the space it leaves is filled with its own left edge, softly blended. */
async function shifted(file, { scale = 0.875, cx = CX, dy = 0, fade = 220, edge = 0 } = {}) {
  const w = Math.round(1280 * scale), h = Math.round(800 * scale);
  const left = Math.round(cx - w / 2), top = Math.round((H - h) / 2 + dy);
  // The left edge as one column, aligned with the still, then stretched across: the join has the same colours on both sides.
  const strip = await sharp(file).extract({ left: 0, top: 0, width: 24, height: 800 }).resize(8, h, { fit: "fill" }).blur(26).toBuffer(); // blurred so a snowflake there does not become a streak
  const pad = { top: Math.max(0, top), bottom: Math.max(0, H - top - h) }, cut = Math.max(0, -top);
  const column = await sharp(strip).extend({ ...pad, left: 0, right: 0, extendWith: "copy" }).toBuffer();
  const base = await sharp(await sharp(column).extract({ left: 0, top: cut, width: 8, height: H }).toBuffer()).resize(W, H, { fit: "fill" }).blur(12).toBuffer();
  const v = edge ? `<linearGradient id="v" x2="0" y2="1"><stop offset="0"/><stop offset="${edge / h}" stop-opacity="0"/><stop offset="${1 - edge / h}" stop-opacity="0"/><stop offset="1"/></linearGradient>` : "";
  const mask = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g"><stop offset="0" stop-color="#000"/><stop offset="${fade / w}" stop-color="#fff"/></linearGradient>${v}</defs><rect width="${w}" height="${h}" fill="url(#g)"/>${edge ? `<rect width="${w}" height="${h}" fill="url(#v)"/>` : ""}</svg>`)).extractChannel(0).raw().toBuffer();
  const art = await sharp(file).resize(w, h).removeAlpha().joinChannel(mask, { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();
  const x0 = Math.max(0, left), y0 = Math.max(0, top);
  const crop = await sharp(art).extract({ left: x0 - left, top: y0 - top, width: Math.min(W, left + w) - x0, height: Math.min(H, top + h) - y0 }).toBuffer();
  return sharp(base).composite([{ input: crop, left: x0, top: y0 }]).png().toBuffer();
}

async function onNight(file, height, { top, stops, glow }) {
  let s = 7, dots = ""; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 70; i++) { const x = rnd() * W, y = rnd() * H, q = rnd(), big = q > 0.85; dots += `<circle cx="${x}" cy="${y}" r="${big ? 9 + q * 9 : 1 + q * 2}" fill="${big ? "#ffc766" : "#fff"}" opacity="${big ? 0.16 : 0.5}"/>`; }
  const bg = svg(`<defs><linearGradient id="g" x2="0" y2="1">${stops.map(([c, o]) => `<stop offset="${o}" stop-color="${c}"/>`).join("")}</linearGradient><radialGradient id="h"><stop offset="0" stop-color="${glow}" stop-opacity=".38"/><stop offset="1" stop-color="${glow}" stop-opacity="0"/></radialGradient></defs><rect width="${W}" height="${H}" fill="url(#g)"/>${dots}<circle cx="${CX}" cy="340" r="400" fill="url(#h)"/>`);
  const art = await sharp(file).resize({ height }).toBuffer({ resolveWithObject: true });
  return sharp(bg).composite([{ input: art.data, left: CX - Math.round(art.info.width / 2), top }]).png().toBuffer();
}

/** Keeps the text side dark enough to read, then adds the logo. */
async function finish(img, name, { shade = 0.45, format = "webp" } = {}) {
  const layers = [{ input: svg(`<defs><linearGradient id="s"><stop offset="0" stop-color="#0d0716" stop-opacity="${shade}"/><stop offset=".6" stop-color="#0d0716" stop-opacity="0"/></linearGradient></defs><rect width="${W}" height="${H}" fill="url(#s)"/>`), left: 0, top: 0 }, { input: logo, left: 64, top: 540 }];
  const file = join(OUT, `${name}.${format}`), out = sharp(img).composite(layers).removeAlpha();
  await (format === "jpg" ? out.jpeg({ quality: 86, mozjpeg: true }) : out.webp({ quality: 92, effort: 6 })).toFile(file);
  console.log(`${file} ${(statSync(file).size / 1024).toFixed(0)} KB`);
}

const still = (k) => `public/art/catalogue/${k}-16x10-1280.webp`;
const night = { stops: [["#071226", 0], ["#15294d", 0.7], ["#3a2b3f", 1]], glow: "#ffb44d" };
await Promise.all([
  onNight("public/art/cards/snow-globe-3d.webp", 600, { ...night, top: 22 }).then((i) => finish(i, "snow-globe", { shade: 0.2 })),
  shifted(still("christmas-tree"), { scale: 0.8 }).then((i) => finish(i, "christmas-tree")),
  shifted(still("special-gift"), { scale: 0.95, dy: 25 }).then((i) => finish(i, "special-gift")),
  shifted(still("warm-wishes"), { scale: 0.82, cx: 900 }).then((i) => finish(i, "warm-wishes", { shade: 0.6 })),
  shifted(still("new-year-2027"), { scale: 0.62, cx: 900, fade: 120, edge: 70 }).then((i) => finish(i, "new-year-2027")),
  shifted(still("new-year-celebration"), { scale: 0.8 }).then((i) => finish(i, "new-year-celebration")),
  onNight("public/art/lumi/lumi-awake.webp", 430, { stops: [["#1b0f33", 0], ["#3a2262", 0.7], ["#5b3d7f", 1]], glow: "#ffd98a", top: 100 }).then((i) => finish(i, "lumis-wish", { shade: 0.2 })),
  shifted("scripts/share/src/envelope-open.webp", { scale: 0.86, dy: 25 }).then((i) => finish(i, "lumis-wish-cinema")),
  // Complete pictures, served exactly as they are: nothing is ever drawn on them.
  shifted(still("special-gift"), { scale: 0.95, dy: 25, cx: 600, fade: 60 }).then((i) => finish(i, "surprise", { shade: 0.2, format: "jpg" })),
  shifted("scripts/share/src/envelope-sealed.webp", { scale: 1, cx: 600, fade: 1 }).then((i) => finish(i, "private", { shade: 0.2, format: "jpg" })),
]);
