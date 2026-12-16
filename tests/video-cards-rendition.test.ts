/**
 * Adaptive playback for Standard video cards (src/components/cards/video/rendition.ts): full quality by default, the light rendition
 * only for slow connections or Save-Data, and catalogue previews always light. Pure logic, no browser.
 */
import { describe, expect, it } from "vitest";
import { connectionIsSlow, initialRendition, renditionSrc } from "@/components/cards/video/rendition";
import { videoCardData } from "@/modules/templates/video-catalogue.data";
import { videoEntriesFor } from "@/modules/templates/catalogue";
import { offeredVideoKeys } from "@/modules/templates/availability";
import { readFileSync } from "node:fs";
import { lightEncodeArgs, LIGHT_PROFILE, planImport } from "@/modules/video-cards/import-core";
import type { VideoCardData } from "@/modules/templates/video-types";

const card = videoCardData["make-a-wish"];

describe("which file a video card plays", () => {
  it("plays full quality when the browser reports nothing (Safari, Firefox), a fast connection, or only a '3g'/low-downlink estimate", () => {
    // Chrome's estimates misfire on good connections (VC6A: a fast desktop reported "3g", rtt 1400, downlink 1.55): never downgrade on them.
    for (const c of [null, undefined, {}, { effectiveType: "4g", downlink: 10 }, { effectiveType: "4g", downlink: 0 }, { downlink: 5 }, { effectiveType: "3g", downlink: 1.55 }, { effectiveType: "4g", downlink: 1.6 }]) {
      expect(connectionIsSlow(c)).toBe(false);
      expect(renditionSrc(card.asset, initialRendition(card.asset, c))).toBe(card.asset.video.src);
    }
  });
  it("starts on the light rendition only for Save-Data or a 2G connection", () => {
    for (const c of [{ saveData: true, effectiveType: "4g", downlink: 20 }, { effectiveType: "2g" }, { effectiveType: "slow-2g" }]) {
      expect(connectionIsSlow(c)).toBe(true);
      expect(renditionSrc(card.asset, initialRendition(card.asset, c))).toBe(card.asset.light!.src);
    }
  });
  it("falls back to the full video when a card has no light rendition yet", () => {
    const noLight = { ...card.asset, light: null };
    expect(initialRendition(noLight, { saveData: true })).toBe("full");
    expect(renditionSrc(noLight, "light")).toBe(card.asset.video.src);
  });
  it("catalogue tile previews use the light file, never the full-quality video", () => {
    const entries = videoEntriesFor(offeredVideoKeys(true));
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      const v = videoCardData[e.key as keyof typeof videoCardData];
      expect(e.previewSrc).toBe(v.asset.light!.src);
      expect(e.previewSrc).not.toBe(v.asset.video.src);
    }
  });
});

describe("light rendition encoding and import", () => {
  it("downscales to 480×840 without cropping, caps the bitrate and keeps fast start", () => {
    const a = lightEncodeArgs("in.mp4", "out.mp4", true);
    expect(a.join(" ")).toContain("scale=480:840");
    expect(a.join(" ")).not.toMatch(/crop/);
    expect(a).toEqual(expect.arrayContaining(["-maxrate", "900k", "+faststart", "aac"]));
  });
  it("a card without a light file gets a 'rendition' action (adds a file, rewrites nothing); with one, the import is unchanged", () => {
    const base = (Object.values(videoCardData) as VideoCardData[]).find((v) => v.status === "available")!;
    const intake = JSON.parse(readFileSync("docs/standard-video-cards/intake/2026-12-16-collection.json", "utf8"));
    const c = intake.cards.find((x: { key: string }) => x.key === base.key);
    const one = { ...intake, cards: [c] };
    const sources = new Map([[c.source, { sha256: base.asset.source.sha256, bytes: base.asset.source.bytes }]]);
    const reserved = new Set<string>();
    expect(planImport({ intake: one, existing: { [base.key]: base }, reserved, sources }).actions).toEqual([{ kind: "unchanged", key: base.key, version: base.asset.version }]);
    const without = { ...base, asset: { ...base.asset, light: null } };
    expect(planImport({ intake: one, existing: { [base.key]: without }, reserved, sources }).actions).toEqual([{ kind: "rendition", key: base.key, version: base.asset.version }]);
    const oldProfile = { ...base, asset: { ...base.asset, light: { ...base.asset.light!, profile: "old" } } };
    expect(planImport({ intake: one, existing: { [base.key]: oldProfile }, reserved, sources }).actions[0]).toMatchObject({ kind: "new-version", version: base.asset.version + 1 });
    expect(base.asset.light!.profile).toBe(LIGHT_PROFILE);
  });
});
