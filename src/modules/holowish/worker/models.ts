import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";

/**
 * Pinned segmentation/matting model weights (HW4-B4). Every entry is fixed to an exact upstream commit, byte size and SHA-256, and the
 * worker refuses a file that does not match before loading it. Weights are ONNX graphs (data, no code execution such as pickle).
 * Inference is self-hosted: personal videos are never sent to a third-party AI service.
 *
 * Licences were read from the upstream repositories on 2026-12-21 (see HW4-B4-IMPLEMENTATION-REPORT.md, section 2).
 */
export type ModelId = "modnet" | "modnet-q8" | "mediapipe-selfie" | "mediapipe-selfie-landscape" | "pphumanseg" | "birefnet-lite-fp16";

export type ModelSpec = {
  id: ModelId;
  file: string;
  url: string;
  bytes: number;
  sha256: string;
  licence: string;
  upstream: string;
  /** production: may be configured for the worker; reference: evaluation only (too slow for the CPU budget). */
  role: "production" | "candidate" | "reference";
  input: { width: number; height: number; layout: "nchw" | "nhwc"; norm: "modnet" | "unit" | "imagenet" | "pphumanseg" };
};

const hf = (repo: string, rev: string, file: string) => `https://huggingface.co/${repo}/resolve/${rev}/${file}`;

export const HOLO_MODELS: Record<ModelId, ModelSpec> = {
  modnet: {
    id: "modnet", file: "modnet.onnx", bytes: 25_888_640, sha256: "07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9",
    url: hf("Xenova/modnet", "fa2fa546052fba4c08921230a26cc69a333fca12", "onnx/model.onnx"),
    licence: "Apache-2.0 (code and models, upstream README)", upstream: "https://github.com/ZHKKKe/MODNet (ONNX export by Xenova / Hugging Face)",
    role: "production", input: { width: 512, height: 512, layout: "nchw", norm: "modnet" },
  },
  "modnet-q8": {
    id: "modnet-q8", file: "modnet-q8.onnx", bytes: 6_632_188, sha256: "92e49898c3e05a6d7a944fc67a8cb87c4aad754ffb6ebd949528c7d1105fee3a",
    url: hf("Xenova/modnet", "fa2fa546052fba4c08921230a26cc69a333fca12", "onnx/model_quantized.onnx"),
    licence: "Apache-2.0", upstream: "https://github.com/ZHKKKe/MODNet (int8 dynamic quantisation by Xenova)",
    role: "candidate", input: { width: 512, height: 512, layout: "nchw", norm: "modnet" },
  },
  "mediapipe-selfie": {
    id: "mediapipe-selfie", file: "mediapipe-selfie.onnx", bytes: 462_352, sha256: "3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad",
    url: hf("onnx-community/mediapipe_selfie_segmentation", "be49485c8e027524be38591817fc5cd31bd9d00e", "onnx/model.onnx"),
    licence: "Apache-2.0", upstream: "https://github.com/google-ai-edge/mediapipe (selfie_segmentation, ONNX conversion by onnx-community)",
    role: "candidate", input: { width: 256, height: 256, layout: "nchw", norm: "unit" },
  },
  "mediapipe-selfie-landscape": {
    id: "mediapipe-selfie-landscape", file: "mediapipe-selfie-landscape.onnx", bytes: 462_338, sha256: "7a0adcfdb1715d3b0ff0f61486d8a181c33f4a208343a5abfccbc6540e872d24",
    url: hf("onnx-community/mediapipe_selfie_segmentation_landscape", "2497d5bec26c626c7b3c4edc6e1fefc21b64f6c3", "onnx/model.onnx"),
    licence: "Apache-2.0", upstream: "https://github.com/google-ai-edge/mediapipe (selfie_segmentation_landscape)",
    role: "candidate", input: { width: 256, height: 144, layout: "nchw", norm: "unit" },
  },
  pphumanseg: {
    id: "pphumanseg", file: "pphumanseg-2023mar.onnx", bytes: 6_163_938, sha256: "552d8a984054e59b5d773d24b9b12022b22046ceb2bbc4c9aaeaceb36a9ddf24",
    url: hf("opencv/human_segmentation_pphumanseg", "e876e63603f6c65c1a22576bfd5fc7c07ecf9eb9", "human_segmentation_pphumanseg_2023mar.onnx"),
    licence: "Apache-2.0 (PaddlePaddle Authors)", upstream: "https://github.com/PaddlePaddle/PaddleSeg (OpenCV Zoo port)",
    role: "candidate", input: { width: 192, height: 192, layout: "nchw", norm: "pphumanseg" },
  },
  "birefnet-lite-fp16": {
    id: "birefnet-lite-fp16", file: "birefnet-lite-fp16.onnx", bytes: 114_538_221, sha256: "d39b897ceb16ae654c1731f3dba0cf9b368d9cae74b5a57459b455cc8bfec402",
    url: hf("onnx-community/BiRefNet_lite-ONNX", "de15b22ba131738a16dff04aab8bdf8dc32e3ac1", "onnx/model_fp16.onnx"),
    licence: "MIT", upstream: "https://github.com/ZhengPeng7/BiRefNet",
    role: "reference", input: { width: 1024, height: 1024, layout: "nchw", norm: "imagenet" },
  },
};

export class ModelIntegrityError extends Error {
  constructor(readonly id: string, readonly reason: string) { super(`model ${id}: ${reason}`); }
}

export async function sha256OfFile(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/** Resolves a model file inside dir and verifies its exact size and SHA-256. Throws ModelIntegrityError otherwise. */
export async function verifiedModelPath(dir: string, id: ModelId): Promise<string> {
  const spec = HOLO_MODELS[id];
  if (!spec) throw new ModelIntegrityError(id, "unknown model");
  if (!path.isAbsolute(dir)) throw new ModelIntegrityError(id, "model directory must be absolute");
  const file = path.join(dir, spec.file);
  const s = await stat(file).catch(() => null);
  if (!s?.isFile()) throw new ModelIntegrityError(id, "missing");
  if (s.size !== spec.bytes) throw new ModelIntegrityError(id, "size mismatch");
  if ((await sha256OfFile(file)) !== spec.sha256) throw new ModelIntegrityError(id, "checksum mismatch");
  return file;
}
