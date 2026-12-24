/**
 * HDR to SDR conversion for iPhone/Android HDR footage (HW4-B4). Phones record HLG (iPhone: HEVC Main10, BT.2020, HLG, usually with a
 * Dolby Vision profile 8.4 layer whose base layer is plain HLG) or PQ (HDR10). Every HoloWish output is SDR BT.709 8-bit, so HDR sources are
 * tone-mapped during normalisation instead of being reinterpreted as SDR (which looks washed out and grey).
 *
 * The conversion is a deterministic 3D LUT generated here from the published transfer functions and applied with FFmpeg's built-in lut3d
 * filter, so it behaves identically on every FFmpeg build (no zimg/libplacebo dependency, which the local Homebrew build lacks):
 *
 *   R'G'B' (BT.2020, HLG or PQ signal)
 *     -> display light in nits   HLG: BT.2100 inverse OETF + OOTF for a 1000-nit display (system gamma 1.2); PQ: ST 2084 EOTF
 *     -> BT.709 primaries        linear 3x3 matrix (BT.2087)
 *     -> SDR                     reference white 203 nits (BT.2408) = 1.0; luminance is kept linear up to a knee at 0.7 and compressed
 *                                smoothly above it (slope 1 at the knee, asymptote 1.0), hue-preserving; out-of-gamut colour is
 *                                desaturated towards its own luminance rather than clipped per channel
 *     -> BT.1886 / gamma 2.4 encoding
 */
export type DynamicRange = "sdr" | "hlg" | "pq";

export function dynamicRangeOf(v: { colorTransfer?: string | null } | null | undefined): DynamicRange {
  const t = v?.colorTransfer ?? "";
  if (t === "arib-std-b67") return "hlg";
  if (t === "smpte2084") return "pq";
  return "sdr";
}

const HLG_A = 0.17883277, HLG_B = 1 - 4 * HLG_A, HLG_C = 0.5 - HLG_A * Math.log(4 * HLG_A);
const hlgInverseOetf = (e: number) => (e <= 0.5 ? (e * e) / 3 : (Math.exp((e - HLG_C) / HLG_A) + HLG_B) / 12);
const PQ = { m1: 2610 / 16384, m2: (2523 / 4096) * 128, c1: 3424 / 4096, c2: (2413 / 4096) * 32, c3: (2392 / 4096) * 32 };
function pqEotfNits(e: number) {
  const p = Math.pow(Math.max(0, e), 1 / PQ.m2);
  return 10000 * Math.pow(Math.max(p - PQ.c1, 0) / (PQ.c2 - PQ.c3 * p), 1 / PQ.m1);
}
const BT2020_TO_709 = [
  [1.6605, -0.5876, -0.0728],
  [-0.1246, 1.1329, -0.0083],
  [-0.0182, -0.1006, 1.1187],
];
const REF_WHITE_NITS = 203, HLG_PEAK_NITS = 1000, KNEE = 0.7;
const knee = (y: number) => (y <= KNEE ? y : KNEE + ((1 - KNEE) * (y - KNEE)) / (y - KNEE + (1 - KNEE)));

/** One LUT entry: signal R'G'B' in [0,1] (BT.2020, HLG or PQ) -> SDR BT.709 R'G'B' in [0,1]. Exported for tests. */
export function toneMapPixel(kind: "hlg" | "pq", r: number, g: number, b: number): [number, number, number] {
  let lin: number[];
  if (kind === "hlg") {
    const e = [r, g, b].map(hlgInverseOetf); // scene light 0..1
    const ys = 0.2627 * e[0] + 0.678 * e[1] + 0.0593 * e[2];
    const ootf = HLG_PEAK_NITS * Math.pow(Math.max(ys, 1e-9), 1.2 - 1);
    lin = e.map((v) => (v * ootf) / REF_WHITE_NITS);
  } else {
    lin = [r, g, b].map((v) => pqEotfNits(v) / REF_WHITE_NITS);
  }
  let c = BT2020_TO_709.map((row) => row[0] * lin[0] + row[1] * lin[1] + row[2] * lin[2]);
  const y = Math.max(0, 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]);
  const ym = knee(y);
  c = c.map((v) => (y > 0 ? (v * ym) / y : 0));
  // Gamut: pull any channel outside [0,1] towards the (already mapped) luminance just enough to fit.
  let t = 0;
  for (const v of c) {
    if (v > 1) t = Math.max(t, (v - 1) / (v - ym));
    if (v < 0) t = Math.max(t, -v / (ym - v));
  }
  c = c.map((v) => Math.min(1, Math.max(0, v + t * (ym - v))));
  return c.map((v) => Math.pow(v, 1 / 2.4)) as [number, number, number];
}

/** The LUT as an Adobe/Resolve .cube file (red varies fastest), the format FFmpeg's lut3d reads. */
export function toneMapCube(kind: "hlg" | "pq", size = 33): string {
  const lines = [`TITLE "mawica ${kind}-bt2020-to-sdr-bt709"`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (let bi = 0; bi < size; bi++) for (let gi = 0; gi < size; gi++) for (let ri = 0; ri < size; ri++) {
    const [r, g, b] = toneMapPixel(kind, ri / (size - 1), gi / (size - 1), bi / (size - 1));
    lines.push(`${r.toFixed(6)} ${g.toFixed(6)} ${b.toFixed(6)}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * The colour part of the normalisation filter chain. SDR sources are converted with an explicit BT.709 matrix; HDR sources go through RGB
 * (BT.2020 matrix), the LUT, and back to BT.709 YUV. `lutPath` must be a local file in the attempt's private directory.
 */
export function colourFilters(range: DynamicRange, w: number, h: number, lutPath: string | null): string {
  if (range === "sdr") return `scale=${w}:${h}:flags=bicubic:out_color_matrix=bt709:out_range=tv`;
  if (!lutPath || !/^\/[A-Za-z0-9._/-]+$/.test(lutPath)) throw new Error("HDR conversion needs a local LUT path");
  return [
    `scale=${w}:${h}:flags=bicubic:in_color_matrix=bt2020:in_range=tv`, "format=gbrp16le",
    `lut3d=file=${lutPath}:interp=tetrahedral`,
    "scale=out_color_matrix=bt709:out_range=tv",
  ].join(",");
}
