// HoloWish HW4-B4 visual QA corpus: normalise + render every clip given, record quantitative metrics, and build a LOCAL comparison preview
// (original | alpha mask | hologram-style composite) for the owner to review in a browser. Development only.
//
//   npx tsx scripts/holowish-render-corpus.mts <abs models dir> <abs output dir> <clip> [<clip> ...]
//
// The output directory must be git-ignored (e.g. storage/holowish-preview): it holds copies of private / licensed test footage and must
// never be committed, published or uploaded. Each clip gets a 440 Hz tone added when it has no audio, so audio passthrough and sync are
// exercised. Options: CORPUS_TIER=STANDARD|PREMIUM (default PREMIUM: 30 s maximum), CORPUS_THREADS (ORT threads, default policy).
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { configuredTools } from "../src/modules/holowish/worker/tools";
import { probeFile } from "../src/modules/holowish/worker/probe";
import { normalise } from "../src/modules/holowish/worker/normalise";
import { renderHolo, RenderRejected } from "../src/modules/holowish/worker/render";
import { dynamicRangeOf } from "../src/modules/holowish/worker/hdr";

const [models, outDir, ...clips] = process.argv.slice(2);
if (!models || !outDir || !path.isAbsolute(models) || !path.isAbsolute(outDir) || clips.length === 0) {
  console.error("usage: holowish-render-corpus.mts <abs models dir> <abs output dir> <clip>...");
  process.exit(2);
}
const tier = (process.env.CORPUS_TIER ?? "PREMIUM") as "STANDARD" | "PREMIUM";
const cfg = configuredTools({});
mkdirSync(outDir, { recursive: true });
const rows: Record<string, unknown>[] = [];

for (const clip of clips) {
  const name = path.basename(clip).replace(/\.[^.]+$/, "").replace(/[^\w-]/g, "_");
  const d = path.join(outDir, name);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  const work = path.join(d, "work");
  mkdirSync(work);
  const row: Record<string, unknown> = { clip: path.basename(clip) };
  try {
    let src = path.resolve(clip);
    const p0 = await probeFile(cfg, src, { cwd: work });
    row.source = { w: p0.video?.width, h: p0.video?.height, codec: p0.video?.codec, fps: p0.video?.fps, range: dynamicRangeOf(p0.video), audio: !!p0.audio, durationMs: p0.durationMs };
    if (!p0.audio) {
      const withTone = path.join(work, "with-tone.mov");
      execFileSync(cfg.ffmpeg, ["-v", "error", "-y", "-i", src, "-f", "lavfi", "-i", "sine=f=440:sample_rate=48000", "-map", "0:v:0", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-shortest", withTone]);
      src = withTone;
    }
    const t0 = Date.now();
    const p = await probeFile(cfg, src, { cwd: work });
    const n = await normalise(cfg, src, path.join(work, "normalised.mp4"), p, { tier, cwd: work });
    const t1 = Date.now();
    const r = await renderHolo(cfg, { src: path.join(work, "normalised.mp4"), facts: { width: n.width, height: n.height, fps: 30, durationMs: n.durationMs, hasAudio: n.hasAudio }, modelsDir: models, cwd: work });
    const t2 = Date.now();
    for (const f of Object.values(r.files)) copyFileSync(f, path.join(d, path.basename(f)));
    copyFileSync(path.join(work, "normalised.mp4"), path.join(d, "original.mp4"));
    Object.assign(row, {
      ok: true, frames: r.stats.frames, durationMs: n.durationMs, normaliseMs: t1 - t0, renderMs: t2 - t1, totalMs: t2 - t0, timings: r.timings,
      inferMsPerFrame: +(r.stats.inferMs / Math.max(1, r.stats.inferences)).toFixed(1), matteRssMB: r.stats.maxRssMB,
      verdict: r.verdict, flicker: r.stats.flicker, multiPersonFraction: r.stats.multiPersonFraction, blobMax: r.stats.blobMax,
      plane: r.plane, sizes: Object.fromEntries([...Object.entries(r.details.videos).map(([k, v]) => [k, v.bytes]), ["poster", r.details.poster.bytes]]),
    });
  } catch (e) {
    Object.assign(row, { ok: false, rejected: e instanceof RenderRejected ? e.code : undefined, error: e instanceof RenderRejected ? undefined : `${(e as Error).name}: ${(e as Error).message.slice(0, 200)}` });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  rows.push(row);
  console.log(JSON.stringify(row));
}
writeFileSync(path.join(outDir, "corpus.json"), JSON.stringify(rows, null, 2));

// Local comparison preview. holo.mp4 is the stacked layout: premultiplied colour plane, 16 px guard band, alpha plane. The page crops the
// two planes with a canvas and composites a simple hologram look (cyan tint, scanlines, additive glow) the way a projection shader would.
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const cards = rows.map((r) => {
  const n = String(r.clip).replace(/\.[^.]+$/, "").replace(/[^\w-]/g, "_");
  const meta = r.ok
    ? `${r.frames} frames · coverage ${(r.verdict as { medianCoverage: number }).medianCoverage} · flicker ${r.flicker} · multi-person ${r.multiPersonFraction} · total ${((r.totalMs as number) / 1000).toFixed(1)} s`
    : `not rendered: ${r.rejected ?? r.error}`;
  return `<section><h2>${esc(String(r.clip))}</h2><p>${esc(meta)}</p>${r.ok ? `<div class="row" data-dir="${esc(n)}" data-w="${(r.plane as { width: number }).width}" data-h="${(r.plane as { height: number }).height}">
  <figure><video src="${esc(n)}/original.mp4" muted loop playsinline></video><figcaption>Original (normalised)</figcaption></figure>
  <figure><canvas class="alpha"></canvas><figcaption>Alpha mask</figcaption></figure>
  <figure><canvas class="holo"></canvas><figcaption>Hologram composite (holo.mp4)</figcaption></figure>
  <figure><video src="${esc(n)}/flat.mp4" muted loop playsinline></video><figcaption>flat.mp4</figcaption></figure>
  <video class="src" src="${esc(n)}/holo.mp4" muted loop playsinline hidden></video></div>` : ""}</section>`;
}).join("\n");
writeFileSync(path.join(outDir, "index.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>HoloWish HW4-B4 local preview (private)</title>
<style>body{font:14px system-ui;background:#0b0d12;color:#dde;margin:24px}section{margin-bottom:32px}.row{display:flex;gap:12px;flex-wrap:wrap}
figure{margin:0}video,canvas{height:320px;background:#000;border-radius:6px;display:block}figcaption{font-size:12px;opacity:.7;margin-top:4px}
.holo{background:radial-gradient(#10202a,#000)}button{margin-bottom:16px}</style></head><body>
<h1>HoloWish HW4-B4 — local comparison preview</h1><p>Private local QA only. Licensed / consented test footage: do not publish, upload or commit.</p>
<button id="play">Play all</button>
${cards}
<script>
const GUARD = 16;
document.getElementById("play").onclick = () => document.querySelectorAll("video").forEach((v) => v.play());
for (const row of document.querySelectorAll(".row")) {
  const w = +row.dataset.w, h = +row.dataset.h, src = row.querySelector("video.src");
  const ca = row.querySelector("canvas.alpha"), ch = row.querySelector("canvas.holo");
  for (const c of [ca, ch]) { c.width = w; c.height = h; }
  const xa = ca.getContext("2d", { willReadFrequently: true }), xh = ch.getContext("2d", { willReadFrequently: true });
  const tick = () => {
    if (src.readyState >= 2) {
      xa.drawImage(src, 0, h + GUARD, w, h, 0, 0, w, h);
      xh.drawImage(src, 0, 0, w, h, 0, 0, w, h);
      const a = xa.getImageData(0, 0, w, h), c = xh.getImageData(0, 0, w, h), t = performance.now() / 1000;
      for (let y = 0, i = 0; y < h; y++) {
        const scan = 0.82 + 0.18 * Math.sin(y * 1.4 + t * 6);
        for (let x = 0; x < w; x++, i += 4) {
          const al = Math.max(0, Math.min(1, (a.data[i] - 16) / 219)); // limited-range luma -> alpha
          const l = (0.3 * c.data[i] + 0.59 * c.data[i + 1] + 0.11 * c.data[i + 2]) / 255; // premultiplied colour
          c.data[i] = 40 * al + 90 * l * scan; c.data[i + 1] = 160 * al * scan + 120 * l; c.data[i + 2] = 200 * al * scan + 80 * l; c.data[i + 3] = 255 * Math.min(1, al * 0.95);
          a.data[i] = a.data[i + 1] = a.data[i + 2] = 255 * al;
        }
      }
      xa.putImageData(a, 0, 0); xh.putImageData(c, 0, 0);
    }
    requestAnimationFrame(tick);
  };
  row.querySelector("figure video").addEventListener("play", () => src.play());
  tick();
}
</script></body></html>`);
console.log(`preview: ${path.join(outDir, "index.html")}`);
