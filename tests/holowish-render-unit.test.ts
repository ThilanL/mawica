// HW4-B4 unit tests: matting core (temporal smoothing, guided refinement, statistics), HDR tone mapping, rendition geometry, the
// foreground verdict, render argument safety and the model manifest. No database, no models, no network.
import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { countBlobs, frameStats, makeGuidedUpsampler, makeTemporalSmoother, staticFlicker, toAlpha, toModelInput } from "@/modules/holowish/worker/matte-core.mjs";
import { colourFilters, dynamicRangeOf, toneMapCube, toneMapPixel } from "@/modules/holowish/worker/hdr";
import { fitPlane, foregroundVerdict, inferenceSize, isFaststart, renderArgs, renderStride, RENDER_POLICY } from "@/modules/holowish/worker/render";
import { HOLO_MODELS, ModelIntegrityError, verifiedModelPath } from "@/modules/holowish/worker/models";

const dir = mkdtempSync(path.join(tmpdir(), "holo-render-unit-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

describe("matting core", () => {
  it("temporal smoothing removes flicker where the picture is static and follows real changes at once", () => {
    const n = 100, y = new Float32Array(n).fill(0.5);
    const smooth = makeTemporalSmoother(n);
    let rawFlicker = 0, smFlicker = 0, prevRaw = new Float32Array(n).fill(0.6), prevSm = smooth(prevRaw, y);
    for (let t = 1; t < 60; t++) {
      const raw = new Float32Array(n).map(() => 0.6 + (Math.random() - 0.5) * 0.04); // model noise on a static picture
      const sm = smooth(raw, y);
      rawFlicker += staticFlicker(prevRaw, raw, y, y, n); smFlicker += staticFlicker(prevSm, sm, y, y, n);
      prevRaw = raw; prevSm = sm;
    }
    expect(smFlicker).toBeLessThan(rawFlicker * 0.6);
    // A real change (person moves in: alpha 0 -> 1 and the picture changes) is followed in one frame, no ghosting.
    const s2 = makeTemporalSmoother(1);
    s2(Float32Array.of(0), Float32Array.of(0.2));
    expect(s2(Float32Array.of(1), Float32Array.of(0.8))[0]).toBe(1);
  });

  it("guided refinement upsamples to the output size and snaps matte edges to image edges", () => {
    const lw = 8, lh = 8, ow = 32, oh = 32;
    const pLow = new Float32Array(lw * lh), iLow = new Float32Array(lw * lh), iOut = new Uint8Array(ow * oh);
    // The true edge is at x = 13 of 32 (between low-res pixels); the coarse matte is blurry around it.
    for (let y = 0; y < lh; y++) for (let x = 0; x < lw; x++) { iLow[y * lw + x] = x * 4 + 2 < 13 ? 0.9 : 0.1; pLow[y * lw + x] = x < 3 ? 1 : x === 3 ? 0.5 : 0; }
    for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) iOut[y * ow + x] = x < 13 ? 230 : 25;
    const out = makeGuidedUpsampler(lw, lh, ow, oh, { radius: 1, eps: 1e-4 })(pLow, iLow, iOut);
    expect(out.length).toBe(ow * oh);
    const row = Array.from(out.subarray(16 * ow, 17 * ow));
    expect(row[10]).toBeGreaterThan(200);
    expect(row[16]).toBeLessThan(60);
    expect(row[12] - row[13]).toBeGreaterThan(40); // a sharp step exactly at the image edge, not a 4-pixel ramp
  });

  it("measures coverage, soft edges and separate people", () => {
    const w = 20, h = 10, a = new Float32Array(w * h);
    for (let y = 2; y < 8; y++) { for (let x = 2; x < 6; x++) a[y * w + x] = 1; for (let x = 12; x < 17; x++) a[y * w + x] = 0.9; }
    expect(countBlobs(a, w, h)).toBe(2);
    const s = frameStats(a, w * h);
    expect(s.coverage).toBeCloseTo((24 + 30) / 200, 5);
    expect(countBlobs(new Float32Array(w * h), w, h)).toBe(0);
  });

  it("normalises model inputs and post-processes outputs per model family", () => {
    const rgb = Float32Array.of(255, 0, 127.5);
    expect(Array.from(toModelInput(rgb, 1, 1, "modnet"))).toEqual([1, -1, 0]);
    expect(Array.from(toModelInput(rgb, 1, 1, "unit")).map((v) => +v.toFixed(3))).toEqual([1, 0, 0.5]);
    expect(toAlpha(Float32Array.of(0, 10), 1, 1, "sigmoid")[0]).toBeCloseTo(0.5, 5);
    expect(toAlpha(Float32Array.of(0.2, 0.8), 1, 1, "prob2")[0]).toBeCloseTo(0.8, 5);
    expect(toAlpha(Float32Array.of(1.4), 1, 1, "clip")[0]).toBe(1);
  });
});

describe("HDR to SDR (iPhone HLG / HDR10)", () => {
  it("detects HLG and PQ from the measured transfer characteristic only", () => {
    expect(dynamicRangeOf({ colorTransfer: "arib-std-b67" })).toBe("hlg");
    expect(dynamicRangeOf({ colorTransfer: "smpte2084" })).toBe("pq");
    expect(dynamicRangeOf({ colorTransfer: "bt709" })).toBe("sdr");
    expect(dynamicRangeOf(null)).toBe("sdr");
  });
  it("maps reference white near 85 % linear, keeps black, is monotonic, and never clips colour channels independently", () => {
    const [r] = toneMapPixel("hlg", 0.75, 0.75, 0.75);
    expect(r).toBeCloseTo(Math.pow(0.85, 1 / 2.4), 2);
    expect(toneMapPixel("hlg", 0, 0, 0)).toEqual([0, 0, 0]);
    let prev = -1;
    for (let v = 0; v <= 1; v += 0.05) { const [y] = toneMapPixel("hlg", v, v, v); expect(y).toBeGreaterThanOrEqual(prev); prev = y; }
    const sat = toneMapPixel("hlg", 1, 0, 0); // fully saturated BT.2020 red is out of BT.709 gamut: desaturated, still in range, still red
    expect(sat.every((c) => c >= 0 && c <= 1)).toBe(true);
    expect(sat[0]).toBeGreaterThan(sat[1]);
    const pqWhite = toneMapPixel("pq", 0.58, 0.58, 0.58); // ~203 nits in PQ
    expect(pqWhite[0]).toBeGreaterThan(0.85);
    expect(pqWhite[0]).toBeLessThan(0.97);
  });
  it("produces a complete .cube LUT and refuses a non-local LUT path", () => {
    const cube = toneMapCube("hlg", 5);
    expect(cube.split("\n").filter((l) => /^\d/.test(l))).toHaveLength(125);
    expect(colourFilters("sdr", 720, 1280, null)).toContain("out_color_matrix=bt709");
    expect(() => colourFilters("hlg", 720, 1280, "http://x/lut.cube")).toThrow();
    expect(colourFilters("hlg", 720, 1280, "/tmp/a.cube")).toContain("lut3d=file=/tmp/a.cube");
  });
});

describe("renditions", () => {
  it("fits planes without upscaling, keeps orientation and aspect, even sizes; model input is a multiple of 32", () => {
    expect(fitPlane(1080, 1920, RENDER_POLICY.holoBox)).toEqual({ width: 720, height: 1280 });
    expect(fitPlane(1920, 1080, RENDER_POLICY.holoBox)).toEqual({ width: 1280, height: 720 });
    expect(fitPlane(540, 960, RENDER_POLICY.holoBox)).toEqual({ width: 540, height: 960 });
    expect(fitPlane(720, 1280, RENDER_POLICY.lightBox)).toEqual({ width: 432, height: 768 });
    expect(inferenceSize(720, 1280)).toEqual({ width: 224, height: 384 });
    expect(inferenceSize(1280, 720)).toEqual({ width: 384, height: 224 });
    expect(inferenceSize(720, 1280, 512)).toEqual({ width: 288, height: 512 });
  });
  it("stacked layouts stay within H.264 level limits for broad device decoding", () => {
    const mbs = (w: number, h: number) => Math.ceil(w / 16) * Math.ceil(h / 16);
    const holo = fitPlane(1080, 1920, RENDER_POLICY.holoBox), light = fitPlane(holo.width, holo.height, RENDER_POLICY.lightBox);
    expect(mbs(holo.width, holo.height * 2 + RENDER_POLICY.guardPx)).toBeLessThanOrEqual(8192); // level 4.1 frame size
    expect(mbs(holo.width, holo.height * 2 + RENDER_POLICY.guardPx) * 30).toBeLessThanOrEqual(245_760); // level 4.1 MB/s
    expect(mbs(light.width, light.height * 2 + RENDER_POLICY.guardPx)).toBeLessThanOrEqual(3600); // level 3.1 frame size
  });
  it("keeps full-rate matting for standard clips and halves inference only for long clips (120 s budget)", () => {
    expect(renderStride(15_000)).toBe(1);
    expect(renderStride(16_000)).toBe(1);
    expect(renderStride(16_001)).toBe(2);
    expect(renderStride(30_000)).toBe(2);
  });
  it("rejects clips without enough usable foreground", () => {
    const frames = 100;
    expect(foregroundVerdict({ frames, coverage: Array(frames).fill(0.3) }).ok).toBe(true);
    expect(foregroundVerdict({ frames, coverage: Array(frames).fill(0) }).ok).toBe(false); // no person
    expect(foregroundVerdict({ frames, coverage: Array(frames).fill(0.01) }).ok).toBe(false); // person far too small
    expect(foregroundVerdict({ frames, coverage: [...Array(50).fill(0.4), ...Array(50).fill(0)] }).ok).toBe(false); // only half the time
    expect(foregroundVerdict({ frames: 0, coverage: [] }).ok).toBe(false);
  });
  it("render arguments open local files only, strip metadata, pin frame counts and never upscale or regenerate audio", () => {
    const a = renderArgs("/w/n.mp4", "/w/alpha.mkv", "/w", { width: 720, height: 1280 }, { width: 432, height: 768 }, true, 448);
    const joined = a.join(" ");
    expect(a.filter((x) => x === "-protocol_whitelist").length).toBe(2);
    expect(a.filter((x, i) => a[i - 1] === "-protocol_whitelist").every((v) => v === "file")).toBe(true);
    expect(a.filter((x, i) => a[i - 1] === "-i").every((v) => v.startsWith("file:/w/"))).toBe(true);
    expect(a.filter((x, i) => a[i - 1] === "-frames:v")).toEqual(["448", "448", "448"]);
    expect(a.filter((x, i) => a[i - 1] === "-map_metadata")).toEqual(["-1", "-1", "-1"]);
    expect(joined).toContain("premultiply=inplace=1");
    expect(joined).toContain("alphamerge=shortest=1");
    expect(joined).toContain("vstack=inputs=2:shortest=1");
    expect(a.filter((x, i) => a[i - 1] === "-c:a")).toEqual(["copy", "aac", "copy"]); // original audio copied; light gets a smaller AAC
    expect(joined).not.toMatch(/https?:|tcp:|udp:|rtmp|concat|lavfi|sine|anoisesrc/);
    const silent = renderArgs("/w/n.mp4", "/w/a.mkv", "/w", { width: 720, height: 1280 }, { width: 432, height: 768 }, false, 10);
    expect(silent.filter((x) => x === "-an")).toHaveLength(3);
  });
  it("detects faststart (moov before mdat)", async () => {
    const box = (type: string, len: number) => { const b = Buffer.alloc(len); b.writeUInt32BE(len, 0); b.write(type, 4, "latin1"); return b; };
    writeFileSync(path.join(dir, "fs.mp4"), Buffer.concat([box("ftyp", 24), box("moov", 40), box("mdat", 64)]));
    writeFileSync(path.join(dir, "slow.mp4"), Buffer.concat([box("ftyp", 24), box("mdat", 64), box("moov", 40)]));
    expect(await isFaststart(path.join(dir, "fs.mp4"))).toBe(true);
    expect(await isFaststart(path.join(dir, "slow.mp4"))).toBe(false);
  });
});

describe("model manifest", () => {
  it("pins every model to an exact commit URL, size and SHA-256, with a permissive licence", () => {
    for (const m of Object.values(HOLO_MODELS)) {
      expect(m.url).toMatch(/^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[0-9a-f]{40}\//);
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(m.bytes).toBeGreaterThan(100_000);
      expect(m.licence).toMatch(/^(Apache-2\.0|MIT)/);
    }
    expect(Object.values(HOLO_MODELS).filter((m) => m.role === "production").map((m) => m.id)).toEqual([RENDER_POLICY.model]);
  });
  it("refuses missing, resized or altered weight files and relative directories", async () => {
    await expect(verifiedModelPath("relative/dir", "modnet")).rejects.toBeInstanceOf(ModelIntegrityError);
    await expect(verifiedModelPath(dir, "modnet")).rejects.toThrow(/missing/);
    writeFileSync(path.join(dir, HOLO_MODELS["mediapipe-selfie"].file), Buffer.alloc(10));
    await expect(verifiedModelPath(dir, "mediapipe-selfie")).rejects.toThrow(/size mismatch/);
    writeFileSync(path.join(dir, HOLO_MODELS["mediapipe-selfie"].file), Buffer.alloc(HOLO_MODELS["mediapipe-selfie"].bytes));
    await expect(verifiedModelPath(dir, "mediapipe-selfie")).rejects.toThrow(/checksum mismatch/);
  });
});
