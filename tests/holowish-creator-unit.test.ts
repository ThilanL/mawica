// HW4-B5: HoloWish creator copy and client-side pre-checks (pure). These are courtesy checks only; the server and the worker decide.
import { describe, expect, it } from "vitest";
import { declaredType, failureMessage, GROUP_GUIDANCE, precheck, PROCESSING_ORDER, RECORDING_TIPS, requirementsText, retryableStatus, STAGE_LABEL } from "@/components/create/holowish/messages";

const MB = 1024 * 1024;

describe("HoloWish creator pre-checks", () => {
  it("infers the declared type from the browser type or the extension, refusing non-video files", () => {
    expect(declaredType({ name: "a.mov", type: "video/quicktime" })).toBe("video/quicktime");
    expect(declaredType({ name: "a.MOV", type: "" })).toBe("video/quicktime");
    expect(declaredType({ name: "clip.mp4", type: "application/octet-stream" })).toBe("video/mp4");
    expect(declaredType({ name: "clip.webm", type: "video/webm;codecs=vp9" })).toBe("video/webm");
    expect(declaredType({ name: "photo.jpg", type: "image/jpeg" })).toBeNull();
    expect(declaredType({ name: "clip.mp4", type: "image/png" })).toBeNull(); // a lying extension does not win over a non-video type
    expect(declaredType({ name: "clip.avi", type: "video/x-msvideo" })).toBeNull();
  });

  it("checks size and the advisory duration against the tier, with plain-language messages", () => {
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 10 * MB }, "STANDARD", 12)).toEqual({ ok: true, contentType: "video/mp4" });
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 10 * MB }, "STANDARD", null)).toMatchObject({ ok: true }); // unreadable duration: the worker decides
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 10 * MB }, "STANDARD", 15.4)).toMatchObject({ ok: true });
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 10 * MB }, "STANDARD", 20)).toMatchObject({ ok: false, message: expect.stringContaining("up to 15 seconds") });
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 10 * MB }, "PREMIUM", 20)).toMatchObject({ ok: true });
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 51 * MB }, "PREMIUM", 10)).toMatchObject({ ok: false, message: expect.stringContaining("50 MB") });
    expect(precheck({ name: "a.mp4", type: "video/mp4", size: 100 }, "PREMIUM", 10)).toMatchObject({ ok: false });
    expect(precheck({ name: "a.gif", type: "image/gif", size: MB }, "PREMIUM", 10)).toMatchObject({ ok: false, message: expect.stringContaining("MP4, MOV or WebM") });
    expect(requirementsText("STANDARD")).toContain("15 seconds");
    expect(requirementsText("PREMIUM")).toContain("30 seconds");
  });
});

describe("HoloWish creator guidance and stages", () => {
  it("NO_USABLE_FOREGROUND advises good lighting, facing the camera and filling the frame", () => {
    const m = failureMessage("NO_USABLE_FOREGROUND", "STANDARD");
    expect(m.tips).toBe(RECORDING_TIPS);
    const tips = RECORDING_TIPS.join(" ").toLowerCase();
    expect(tips).toContain("lighting");
    expect(tips).toContain("face the camera");
    expect(tips).toContain("fill");
    expect(m.retrySameFile).toBe(false);
  });

  it("group videos are allowed, with the permission guidance", () => {
    expect(GROUP_GUIDANCE).toMatch(/group videos are welcome/i);
    expect(GROUP_GUIDANCE).toMatch(/everyone visible/i);
    expect(GROUP_GUIDANCE).toMatch(/permission/i);
  });

  it("every worker failure code gets a user-safe message; unknown codes never leak the code and say nothing was charged", () => {
    for (const c of ["DURATION_TOO_LONG", "DURATION_TOO_SHORT", "RESOLUTION_TOO_LOW", "RESOLUTION_TOO_HIGH", "FRAME_RATE_TOO_HIGH", "UNSUPPORTED_CODEC", "CONTAINER_MISMATCH", "NO_VIDEO_STREAM", "MALFORMED_MEDIA"]) {
      const m = failureMessage(c, "PREMIUM");
      expect(m.title.length).toBeGreaterThan(5);
      expect(`${m.title} ${m.detail}`).not.toContain(c);
    }
    expect(failureMessage("DURATION_TOO_LONG", "PREMIUM").detail).toContain("30 seconds");
    const u = failureMessage("RENDER_VERIFY", "STANDARD");
    expect(u.detail).toMatch(/nothing has been charged/i);
    expect(`${u.title} ${u.detail}`).not.toContain("RENDER_VERIFY");
  });

  it("processing is shown as named stages only (no percentages), and only network or server errors are retried", () => {
    expect(PROCESSING_ORDER).toEqual(["queued", "checking", "creating", "finishing", "ready"]);
    for (const label of Object.values(STAGE_LABEL)) expect(label).not.toMatch(/%|\d/);
    expect([0, 408, 429, 500, 503].every(retryableStatus)).toBe(true);
    expect([400, 401, 404, 409, 413, 415, 422].some(retryableStatus)).toBe(false);
  });
});
