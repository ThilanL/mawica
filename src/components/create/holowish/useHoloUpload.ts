"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HOLO_CONSENT } from "@/modules/holowish/consent";
import type { HoloContentType, HoloTier } from "@/modules/holowish/limits";
import { retryableStatus, type UploadStage } from "./messages";

/** The owner-only upload status the server returns (holowish/upload.ts UploadView), as far as the creator needs it. */
export type HoloView = {
  id: string; status: string; tier: HoloTier; chunkSize: number; chunkCount: number; receivedChunks: number[]; failureCode: string | null;
  durationMs: number | null; attached: boolean; stage: UploadStage;
  preview: { poster: string; flat: string; holo: string; holoLight: string; width: number; height: number } | null;
};

export type HoloPhase =
  | { k: "idle" }
  | { k: "uploading"; mediaId: string | null; sent: number; total: number }
  | { k: "interrupted"; mediaId: string | null; message: string }
  | { k: "processing"; mediaId: string; stage: UploadStage }
  | { k: "ready"; mediaId: string; preview: NonNullable<HoloView["preview"]>; durationMs: number | null }
  | { k: "failed"; mediaId: string | null; code: string | null; message?: string }
  | { k: "cancelling" };

const POLL_MS = 2500;
const CHUNK_RETRIES = 3;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string | null, message: string) { super(message); }
}

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok) throw new HttpError(res.status, body.code ?? null, body.error ?? "Something went wrong.");
  return body as T;
}

/** One chunk with real upload-progress events (fetch has no upload progress). Abortable. */
function putChunk(url: string, blob: Blob, onProgress: (loaded: number) => void, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status === 204 || xhr.status === 200) return resolve();
      let code: string | null = null, msg = "That part of the upload failed.";
      try { const b = JSON.parse(xhr.responseText) as { code?: string; error?: string }; code = b.code ?? null; msg = b.error ?? msg; } catch { /* not JSON */ }
      reject(new HttpError(xhr.status, code, msg));
    };
    xhr.onerror = () => reject(new HttpError(0, null, "Connection lost."));
    xhr.onabort = () => reject(new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal.addEventListener("abort", () => { clearTimeout(t); rej(new DOMException("aborted", "AbortError")); }, { once: true });
});

/**
 * HoloWish upload and processing state for the creator (HW4-B5).
 *  - start(file): initiate (idempotent key per chosen file), upload missing 4 MiB chunks with per-chunk retries, complete, then poll.
 *  - retry(): after an interruption, asks the server which chunks it already has and continues from there (same file, same upload).
 *  - cancel(): stops any request in flight and deletes the upload on the server (owner-only).
 *  - restore(mediaId): resumes watching an upload from an interrupted session; the server decides whether it is still the caller's.
 * Upload progress is real bytes sent. Processing progress is the server's stage only: no invented percentages.
 */
export function useHoloUpload(tier: HoloTier, onMediaChange?: (mediaId: string | null) => void) {
  const [phase, setPhase] = useState<HoloPhase>({ k: "idle" });
  const ctl = useRef<AbortController | null>(null);
  const file = useRef<{ blob: File; contentType: HoloContentType; initKey: string } | null>(null);
  const mediaRef = useRef<string | null>(null);
  const notify = useRef(onMediaChange);
  useEffect(() => { notify.current = onMediaChange; }, [onMediaChange]);
  useEffect(() => () => ctl.current?.abort(), []);

  const setMedia = (id: string | null) => {
    if (mediaRef.current === id) return;
    mediaRef.current = id;
    notify.current?.(id);
  };

  const fresh = () => {
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    return c.signal;
  };

  const apply = useCallback((v: HoloView): boolean => {
    if (v.stage === "ready" && v.preview) { setPhase({ k: "ready", mediaId: v.id, preview: v.preview, durationMs: v.durationMs }); return true; }
    if (v.stage === "failed" || v.stage === "rejected") { setPhase({ k: "failed", mediaId: v.id, code: v.failureCode }); return true; }
    if (v.stage === "ready") { setPhase({ k: "failed", mediaId: v.id, code: null }); return true; } // READY but no verified preview: never offered
    setPhase({ k: "processing", mediaId: v.id, stage: v.stage === "uploading" ? "queued" : v.stage });
    return false;
  }, []);

  const poll = useCallback(async (id: string, signal: AbortSignal) => {
    for (;;) {
      const res = await fetch(`/api/holowish/uploads/${id}`, { cache: "no-store", credentials: "same-origin", signal });
      if (res.status === 404 || res.status === 401) { setMedia(null); setPhase({ k: "failed", mediaId: null, code: null, message: "This upload is no longer available. Please upload your video again." }); return; }
      if (res.ok && apply((await res.json()) as HoloView)) return;
      await sleep(POLL_MS, signal);
    }
  }, [apply]);

  const sendMissing = useCallback(async (v: HoloView, signal: AbortSignal) => {
    const f = file.current!;
    const have = new Set(v.receivedChunks);
    const total = f.blob.size;
    let done = v.receivedChunks.reduce((n, i) => n + Math.min(v.chunkSize, total - i * v.chunkSize), 0);
    setPhase({ k: "uploading", mediaId: v.id, sent: done, total });
    for (let i = 0; i < v.chunkCount; i++) {
      if (have.has(i)) continue;
      const blob = f.blob.slice(i * v.chunkSize, Math.min(total, (i + 1) * v.chunkSize));
      for (let attempt = 0; ; attempt++) {
        try {
          await putChunk(`/api/holowish/uploads/${v.id}/chunks/${i}`, blob, (loaded) => setPhase({ k: "uploading", mediaId: v.id, sent: done + loaded, total }), signal);
          break;
        } catch (e) {
          if (e instanceof HttpError && retryableStatus(e.status) && attempt < CHUNK_RETRIES) { await sleep(1000 * 2 ** attempt, signal); continue; }
          throw e;
        }
      }
      done += blob.size;
      setPhase({ k: "uploading", mediaId: v.id, sent: done, total });
    }
    const after = await json<HoloView>(await fetch(`/api/holowish/uploads/${v.id}/complete`, { method: "POST", credentials: "same-origin", signal }));
    if (!apply(after)) await poll(v.id, signal);
  }, [apply, poll]);

  const fail = useCallback((e: unknown) => {
    if (e instanceof DOMException && e.name === "AbortError") return;
    const id = mediaRef.current;
    if (e instanceof HttpError) {
      if (retryableStatus(e.status) || e.code === "UPLOAD_INCOMPLETE" || e.code === "CHUNK_LENGTH_MISMATCH") {
        return setPhase({ k: "interrupted", mediaId: id, message: e.status === 0 ? "The connection dropped while uploading." : e.message });
      }
      return setPhase({ k: "failed", mediaId: id, code: e.code, message: e.message });
    }
    setPhase({ k: "interrupted", mediaId: id, message: "The upload was interrupted." });
  }, []);

  const start = useCallback(async (blob: File, contentType: HoloContentType) => {
    if (phase.k === "uploading" || phase.k === "processing" || phase.k === "cancelling") return; // one upload at a time: no duplicate submission
    const signal = fresh();
    const previous = mediaRef.current;
    file.current = { blob, contentType, initKey: crypto.randomUUID() };
    setPhase({ k: "uploading", mediaId: null, sent: 0, total: blob.size });
    try {
      if (previous) {
        // A failed or rejected earlier video still counts towards the pending limit until removed: remove it first (owner-only, idempotent).
        await fetch(`/api/holowish/uploads/${previous}`, { method: "DELETE", credentials: "same-origin", signal }).catch(() => {});
        setMedia(null);
      }
      const v = await json<HoloView>(await fetch("/api/holowish/uploads", {
        method: "POST", credentials: "same-origin", signal,
        headers: { "Content-Type": "application/json", "Idempotency-Key": file.current.initKey },
        body: JSON.stringify({ tier, contentType, byteSize: blob.size, consent: { version: HOLO_CONSENT.version, accepted: true } }),
      }));
      setMedia(v.id);
      await sendMissing(v, signal);
    } catch (e) { fail(e); }
  }, [phase.k, tier, sendMissing, fail]);

  const retry = useCallback(async () => {
    const f = file.current;
    if (!f || phase.k !== "interrupted") return;
    const signal = fresh();
    try {
      if (!mediaRef.current) {
        // The initiation itself failed: repeat it with the SAME key (the server replays it instead of creating a second upload).
        const v = await json<HoloView>(await fetch("/api/holowish/uploads", {
          method: "POST", credentials: "same-origin", signal,
          headers: { "Content-Type": "application/json", "Idempotency-Key": f.initKey },
          body: JSON.stringify({ tier, contentType: f.contentType, byteSize: f.blob.size, consent: { version: HOLO_CONSENT.version, accepted: true } }),
        }));
        setMedia(v.id);
        return await sendMissing(v, signal);
      }
      const v = await json<HoloView>(await fetch(`/api/holowish/uploads/${mediaRef.current}`, { cache: "no-store", credentials: "same-origin", signal }));
      if (v.stage === "uploading") return await sendMissing(v, signal);
      if (!apply(v)) await poll(v.id, signal);
    } catch (e) { fail(e); }
  }, [phase.k, tier, sendMissing, apply, poll, fail]);

  /** Deletes the upload (any state while unattached) and returns to the file picker. */
  const cancel = useCallback(async () => {
    ctl.current?.abort();
    const id = mediaRef.current;
    file.current = null;
    if (!id) { setPhase({ k: "idle" }); return; }
    setPhase({ k: "cancelling" });
    try {
      await fetch(`/api/holowish/uploads/${id}`, { method: "DELETE", credentials: "same-origin" });
    } catch { /* unattached media expires on its own (24 h) */ }
    setMedia(null);
    setPhase({ k: "idle" });
  }, []);

  const restore = useCallback(async (id: string) => {
    const signal = fresh();
    setMedia(id);
    setPhase({ k: "processing", mediaId: id, stage: "queued" });
    try {
      const res = await fetch(`/api/holowish/uploads/${id}`, { cache: "no-store", credentials: "same-origin", signal });
      if (!res.ok) { setMedia(null); setPhase({ k: "idle" }); return; } // gone, expired or not this account's: start fresh
      const v = (await res.json()) as HoloView;
      if (v.attached) { setMedia(null); setPhase({ k: "idle" }); return; } // already used by a published card
      if (v.stage === "uploading") { setPhase({ k: "interrupted", mediaId: id, message: "Your upload was interrupted. Choose the same video again to continue." }); return; }
      if (!apply(v)) await poll(id, signal);
    } catch (e) { fail(e); }
  }, [apply, poll, fail]);

  /** After an interrupted session the file object is gone: re-choosing the same file continues the existing upload. */
  const resumeWith = useCallback(async (blob: File, contentType: HoloContentType) => {
    const id = mediaRef.current;
    if (!id || phase.k !== "interrupted") return start(blob, contentType);
    const signal = fresh();
    try {
      const v = await json<HoloView & { declaredByteSize?: number }>(await fetch(`/api/holowish/uploads/${id}`, { cache: "no-store", credentials: "same-origin", signal }));
      if (v.stage !== "uploading" || v.declaredByteSize !== blob.size) {
        // A different file (or the upload moved on): remove the old one and start over.
        await fetch(`/api/holowish/uploads/${id}`, { method: "DELETE", credentials: "same-origin" }).catch(() => {});
        setMedia(null);
        setPhase({ k: "idle" });
        file.current = null;
        return start(blob, contentType);
      }
      file.current = { blob, contentType, initKey: crypto.randomUUID() };
      await sendMissing(v, signal);
    } catch (e) { fail(e); }
  }, [phase.k, start, sendMissing, fail]);

  return { phase, start, retry, cancel, restore, resumeWith, hasFile: () => file.current !== null };
}
