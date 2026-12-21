// HoloWish matting core (HW4-B4). Plain ES module with no dependencies so the sandboxed inference child (matte-child.mjs) can load it
// without a TypeScript toolchain; types are in matte-core.d.mts. Everything works on one frame at a time with fixed-size buffers: memory is
// bounded by the frame size, never by the clip length.

/** Antialiased (triangle, support scaled by the ratio) separable resampling weights for one axis. */
export function axisWeights(src, dst) {
  const scale = src / dst;
  const support = Math.max(1, scale);
  const out = [];
  for (let i = 0; i < dst; i++) {
    const center = (i + 0.5) * scale - 0.5;
    const lo = Math.max(0, Math.floor(center - support));
    const hi = Math.min(src - 1, Math.ceil(center + support));
    const w = [];
    let sum = 0;
    for (let j = lo; j <= hi; j++) {
      const v = Math.max(0, 1 - Math.abs((j - center) / support));
      w.push(v);
      sum += v;
    }
    if (sum === 0) { w.fill(0); w[Math.min(w.length - 1, Math.max(0, Math.round(center) - lo))] = 1; sum = 1; }
    out.push({ lo, w: Float32Array.from(w, (v) => v / sum) });
  }
  return out;
}

/** Resampler for interleaved 8-bit images (channels 1 or 3) or float planes; weights are computed once per geometry. */
export function makeResampler(sw, sh, dw, dh) {
  const wx = axisWeights(sw, dw), wy = axisWeights(sh, dh);
  return {
    /** src: Uint8Array|Float32Array (sw*sh*ch, interleaved) -> Float32Array (dw*dh*ch, interleaved) */
    run(src, ch, tmp) {
      const mid = tmp && tmp.length >= dw * sh * ch ? tmp : new Float32Array(dw * sh * ch);
      for (let y = 0; y < sh; y++) {
        const row = y * sw * ch, orow = y * dw * ch;
        for (let x = 0; x < dw; x++) {
          const { lo, w } = wx[x];
          for (let c = 0; c < ch; c++) {
            let acc = 0;
            for (let k = 0; k < w.length; k++) acc += w[k] * src[row + (lo + k) * ch + c];
            mid[orow + x * ch + c] = acc;
          }
        }
      }
      const out = new Float32Array(dw * dh * ch);
      for (let y = 0; y < dh; y++) {
        const { lo, w } = wy[y];
        const orow = y * dw * ch;
        for (let i = 0; i < dw * ch; i++) {
          let acc = 0;
          for (let k = 0; k < w.length; k++) acc += w[k] * mid[(lo + k) * dw * ch + i];
          out[orow + i] = acc;
        }
      }
      return out;
    },
  };
}

/** Interleaved RGB floats (0..255) -> NCHW model input with the model's normalisation. */
export function toModelInput(rgb, w, h, norm, out) {
  const n = w * h;
  const t = out && out.length === 3 * n ? out : new Float32Array(3 * n);
  const mean = norm === "imagenet" ? [0.485, 0.456, 0.406] : norm === "unit" ? [0, 0, 0] : [0.5, 0.5, 0.5];
  const std = norm === "imagenet" ? [0.229, 0.224, 0.225] : norm === "unit" ? [1, 1, 1] : [0.5, 0.5, 0.5];
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) t[c * n + i] = (rgb[i * 3 + c] / 255 - mean[c]) / std[c];
  }
  return t;
}

/** Model output tensor data -> alpha plane in [0,1] (w*h). */
export function toAlpha(data, w, h, post) {
  const n = w * h;
  const a = new Float32Array(n);
  if (post === "prob2") { // two-channel probabilities (background, person): take the person channel
    for (let i = 0; i < n; i++) a[i] = Math.min(1, Math.max(0, data[n + i]));
  } else if (post === "softmax2") { // two-channel logits (background, person)
    for (let i = 0; i < n; i++) { const b = data[i], f = data[n + i]; a[i] = 1 / (1 + Math.exp(b - f)); }
  } else if (post === "sigmoid") {
    for (let i = 0; i < n; i++) a[i] = 1 / (1 + Math.exp(-data[i]));
  } else {
    for (let i = 0; i < n; i++) a[i] = Math.min(1, Math.max(0, data[i]));
  }
  return a;
}

/** Luma (0..1) of interleaved RGB floats or bytes. */
export function luma(rgb, n, out) {
  const y = out && out.length === n ? out : new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = (0.2126 * rgb[i * 3] + 0.7152 * rgb[i * 3 + 1] + 0.0722 * rgb[i * 3 + 2]) / 255;
  return y;
}

/**
 * Motion-adaptive temporal smoothing of the raw per-frame matte (anti-flicker). Where the picture is static, alpha changes are treated as
 * model noise and averaged (rate kMin); where the picture moves or the matte changes a lot, the new value is followed immediately, so moving
 * hands and hair do not leave ghost trails.
 */
export function makeTemporalSmoother(n, o = {}) {
  const kMin = o.kMin ?? 0.3, gainAlpha = o.gainAlpha ?? 2.5, gainMotion = o.gainMotion ?? 12;
  let prevA = null, prevY = null;
  return (raw, y) => {
    if (!prevA) { prevA = Float32Array.from(raw); prevY = Float32Array.from(y); return Float32Array.from(raw); }
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const d = raw[i] - prevA[i];
      const k = Math.min(1, kMin + gainAlpha * Math.abs(d) + gainMotion * Math.abs(y[i] - prevY[i]));
      out[i] = prevA[i] + k * d;
    }
    prevA.set(out); prevY.set(y);
    return out;
  };
}

/** Box mean with radius r (clamped window) via a summed-area table. */
export function boxMean(src, w, h, r) {
  const W = w + 1;
  const sat = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += src[y * w + x]; sat[(y + 1) * W + x + 1] = sat[y * W + x + 1] + row; }
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const s = sat[y1 * W + x1] - sat[y0 * W + x1] - sat[y1 * W + x0] + sat[y0 * W + x0];
      out[y * w + x] = s / ((y1 - y0) * (x1 - x0));
    }
  }
  return out;
}

/**
 * Fast guided filter (He & Sun 2015): the low-resolution matte p is refined and upsampled to the output size using the output-resolution
 * luma I as guide, so matte edges snap to real image edges (hair, clothing) instead of the blocky model grid. Coefficients are computed at
 * low resolution, smoothed, bilinearly upsampled and applied per output pixel: O(output pixels) per frame.
 */
/** Bilinear upsampler (pixel-centre aligned) with precomputed indices: the hot path of edge refinement. */
export function makeBilinear(lw, lh, ow, oh) {
  const axis = (s, d) => {
    const i0 = new Int32Array(d), i1 = new Int32Array(d), f = new Float32Array(d);
    for (let i = 0; i < d; i++) {
      const c = Math.min(s - 1, Math.max(0, (i + 0.5) * (s / d) - 0.5));
      i0[i] = Math.floor(c); i1[i] = Math.min(s - 1, i0[i] + 1); f[i] = c - i0[i];
    }
    return { i0, i1, f };
  };
  const X = axis(lw, ow), Y = axis(lh, oh);
  return (src, out) => {
    const o = out ?? new Float32Array(ow * oh);
    for (let y = 0; y < oh; y++) {
      const r0 = Y.i0[y] * lw, r1 = Y.i1[y] * lw, fy = Y.f[y];
      for (let x = 0; x < ow; x++) {
        const a = X.i0[x], b = X.i1[x], fx = X.f[x];
        const top = src[r0 + a] + fx * (src[r0 + b] - src[r0 + a]);
        const bot = src[r1 + a] + fx * (src[r1 + b] - src[r1 + a]);
        o[y * ow + x] = top + fy * (bot - top);
      }
    }
    return o;
  };
}

export function makeGuidedUpsampler(lw, lh, ow, oh, o = {}) {
  const r = o.radius ?? 3, eps = o.eps ?? 1e-3;
  const bil = makeBilinear(lw, lh, ow, oh);
  const A = new Float32Array(ow * oh), B = new Float32Array(ow * oh);
  /** iOut: output-resolution luma, either floats in 0..1 or 8-bit (Uint8Array, 0..255). */
  return (pLow, iLow, iOut) => {
    const n = lw * lh;
    const ip = new Float32Array(n), ii = new Float32Array(n);
    for (let k = 0; k < n; k++) { ip[k] = iLow[k] * pLow[k]; ii[k] = iLow[k] * iLow[k]; }
    const mI = boxMean(iLow, lw, lh, r), mP = boxMean(pLow, lw, lh, r), mIP = boxMean(ip, lw, lh, r), mII = boxMean(ii, lw, lh, r);
    const a = new Float32Array(n), b = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const cov = mIP[k] - mI[k] * mP[k], v = mII[k] - mI[k] * mI[k];
      a[k] = cov / (v + eps);
      b[k] = mP[k] - a[k] * mI[k];
    }
    bil(boxMean(a, lw, lh, r), A); bil(boxMean(b, lw, lh, r), B);
    const out = new Uint8Array(ow * oh);
    const scale = iOut instanceof Uint8Array ? 1 / 255 : 1;
    for (let k = 0; k < ow * oh; k++) {
      let q = A[k] * iOut[k] * scale + B[k];
      q = q < 0.02 ? 0 : q > 0.98 ? 1 : q; // clamp model noise in solid regions (also helps compression)
      out[k] = Math.round(q * 255);
    }
    return out;
  };
}

/** Number of connected foreground blobs (alpha > 0.5) covering at least minFrac of the frame (4-connectivity). */
export function countBlobs(alpha, w, h, minFrac = 0.01) {
  const n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
  let blobs = 0;
  for (let s = 0; s < n; s++) {
    if (seen[s] || alpha[s] <= 0.5) continue;
    let top = 0, size = 0;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top]; size++;
      const x = p % w, y = (p - x) / w;
      if (x > 0 && !seen[p - 1] && alpha[p - 1] > 0.5) { seen[p - 1] = 1; stack[top++] = p - 1; }
      if (x < w - 1 && !seen[p + 1] && alpha[p + 1] > 0.5) { seen[p + 1] = 1; stack[top++] = p + 1; }
      if (y > 0 && !seen[p - w] && alpha[p - w] > 0.5) { seen[p - w] = 1; stack[top++] = p - w; }
      if (y < h - 1 && !seen[p + w] && alpha[p + w] > 0.5) { seen[p + w] = 1; stack[top++] = p + w; }
    }
    if (size >= minFrac * n) blobs++;
  }
  return blobs;
}

/** Per-frame foreground measurements used for the "usable foreground" decision and for verification. */
export function frameStats(alpha, n) {
  let fg = 0, sum = 0, soft = 0;
  for (let i = 0; i < n; i++) { const a = alpha[i]; sum += a; if (a > 0.5) fg++; if (a > 0.05 && a < 0.95) soft++; }
  return { coverage: fg / n, meanAlpha: sum / n, softFraction: soft / n };
}

/** Mean absolute alpha change between consecutive frames, counted only where the picture itself did not change (pure flicker). */
export function staticFlicker(prevA, a, prevY, y, n, still = 4 / 255) {
  let s = 0, c = 0;
  for (let i = 0; i < n; i++) if (Math.abs(y[i] - prevY[i]) < still) { s += Math.abs(a[i] - prevA[i]); c++; }
  return c ? s / c : 0;
}
