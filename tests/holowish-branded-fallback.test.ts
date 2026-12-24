// HW4-B6: the branded fallback rendition. flat.mp4 must never contain the original background: the worker composites the segmented person
// over the Mawica backdrop inside the same single FFmpeg pass that writes holo.mp4 / holo-light.mp4 (renderArgs). This suite runs that exact
// graph on synthetic inputs whose "recorded background" is saturated green, then measures the decoded output. Needs FFmpeg only.
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { configuredTools } from "@/modules/holowish/worker/tools";
import { RENDER_POLICY, backdropSource, renderArgs } from "@/modules/holowish/worker/render";

const tools = configuredTools({});
const haveFfmpeg = existsSync(tools.ffmpeg) && existsSync(tools.ffprobe);
if (!haveFfmpeg) console.warn("[holowish-branded-fallback] skipped: FFmpeg not found");
const root = mkdtempSync(path.join(tmpdir(), "holo-branded-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const W = 360, H = 640, FRAMES = 30;
const ff = (args: string[]) => execFileSync(tools.ffmpeg, ["-nostdin", "-hide_banner", "-v", "error", ...args], { maxBuffer: 64 * 1024 * 1024 });
/** One decoded RGB frame of a file (optionally cropped), as a pixel reader. */
function frame(file: string, n: number, crop?: { w: number; h: number; x: number; y: number }) {
  const w = crop?.w ?? W, h = crop?.h ?? H;
  const vf = `${crop ? `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},` : ""}select='eq(n\\,${n})',scale=in_range=tv:out_range=pc:in_color_matrix=bt709,format=rgb24`;
  const buf = ff(["-i", file, "-an", "-vf", vf, "-frames:v", "1", "-f", "rawvideo", "-"]);
  expect(buf.length).toBe(w * h * 3);
  return (x: number, y: number) => [buf[(y * w + x) * 3], buf[(y * w + x) * 3 + 1], buf[(y * w + x) * 3 + 2]] as [number, number, number];
}
const isGreenish = ([r, g, b]: number[]) => g > 90 && g > r + 40 && g > b + 40;

describe.skipIf(!haveFfmpeg)("HoloWish branded fallback (flat.mp4)", () => {
  it("composites the person over the Mawica backdrop: no original background where the matte is empty, the person unchanged where it is full", () => {
    const src = path.join(root, "src.mov"), alpha = path.join(root, "alpha.mkv"), out = path.join(root, "out");
    execFileSync("mkdir", ["-p", out]);
    // "Recorded" video: saturated green background, a red "person" block in the middle, AAC tone. Matte: the same block, opaque.
    ff(["-f", "lavfi", "-i", `color=c=0x00c000:s=${W}x${H}:r=30:d=1`, "-f", "lavfi", "-i", `color=c=0xc02020:s=160x320:r=30:d=1`, "-f", "lavfi", "-i", "sine=f=440:d=1:sample_rate=48000",
      "-filter_complex", "[0:v][1:v]overlay=100:160,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv[v]",
      "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-crf", "12", "-c:a", "aac", "-ac", "2", "-frames:v", String(FRAMES), "-f", "mov", "-y", src]);
    ff(["-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:r=30:d=1`, "-f", "lavfi", "-i", `color=c=white:s=160x320:r=30:d=1`,
      "-filter_complex", "[0:v][1:v]overlay=100:160,format=gray[a]", "-map", "[a]", "-c:v", "ffv1", "-frames:v", String(FRAMES), "-f", "matroska", "-y", alpha]);
    execFileSync(tools.ffmpeg, renderArgs(src, alpha, out, { width: W, height: H }, { width: 180, height: 320 }, true, FRAMES), { maxBuffer: 16 * 1024 * 1024 });

    const flat = path.join(out, "flat.mp4");
    for (const n of [0, FRAMES - 1]) {
      const px = frame(flat, n);
      // Where the matte is zero, every sampled pixel is backdrop: midnight-to-plum tones, never the recorded green.
      const outside = [[4, 4], [W - 5, 4], [4, H - 5], [W - 5, H - 5], [W / 2, 40], [40, H / 2], [W - 40, H / 2], [W / 2, H - 40]];
      for (const [x, y] of outside) {
        const p = px(x, y);
        expect(isGreenish(p), `pixel ${x},${y} = ${p}`).toBe(false);
        expect(p[2], `blue-ish backdrop at ${x},${y}`).toBeGreaterThanOrEqual(p[1]);
      }
      // Top corner is the brand midnight (20,12,32) within codec tolerance.
      const c = px(4, 4);
      expect(Math.abs(c[0] - 20) + Math.abs(c[1] - 12) + Math.abs(c[2] - 32)).toBeLessThan(24);
      // Inside the matte the person keeps its own colour (no tint, no darkening).
      const inside = px(180, 320);
      expect(Math.abs(inside[0] - 0xc0)).toBeLessThan(14);
      expect(inside[1]).toBeLessThan(50);
    }
    // Over the whole picture, no pixel outside the person block (with a 6 px codec margin) is green.
    const px = frame(flat, 15);
    let green = 0, n = 0;
    for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
      if (x > 94 && x < 266 && y > 154 && y < 486) continue;
      n++; if (isGreenish(px(x, y))) green++;
    }
    expect(n).toBeGreaterThan(30_000);
    expect(green).toBe(0);
    // The hologram rendition keeps its own contract: premultiplied colour (black outside the person).
    const holo = frame(path.join(out, "holo.mp4"), 15, { w: W, h: H, x: 0, y: 0 });
    expect(Math.max(...holo(4, 4))).toBeLessThan(12);
  });

  it("the backdrop is a still: identical on every frame (grain fixed), so nothing in it moves or reveals anything over time", () => {
    const raw = ff(["-f", "lavfi", "-i", backdropSource(64, 96), "-frames:v", "5", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const size = 64 * 96 * 3;
    expect(raw.length).toBe(size * 5);
    for (let f = 1; f < 5; f++) expect(raw.subarray(f * size, (f + 1) * size).equals(raw.subarray(0, size))).toBe(true);
    expect(RENDER_POLICY.backdrop.id).toBe("mawica-midnight-v1");
    expect(readFileSync(__filename, "utf8")).toContain("never contain the original background");
  });
});
