// Invisible characters in names and messages: joiners that Sinhala, Persian and combined emoji need are kept; everything else goes.
import { describe, expect, it } from "vitest";
import { removeInvisible } from "@/lib/clean-text";
import { createCardSchema } from "@/modules/cards/schema";
import { createRecipientSchema } from "@/modules/scheduling/schema";

const card = (o: Record<string, unknown>) => createCardSchema.safeParse({ templateKey: "snow-globe", recipientName: "Sami", senderName: "Thilan", message: "Hello", musicTrackId: "none", ...o });
const SRI = "ශ\u0DCA\u200Dර\u0DD3මත\u0DD2", FAMILY = "👨\u200D👩\u200D👧", HEART = "❤\uFE0F\u200D🔥", WAVE = "🧑🏽\u200D🚀", PERSIAN = "می\u200Cخواهم";

describe("removeInvisible", () => {
  it("keeps joiners that join something", () => {
    for (const s of [SRI, FAMILY, HEART, WAVE, PERSIAN]) expect(removeInvisible(s)).toBe(s);
  });
  it("removes direction overrides, zero-width spaces, marks and joiners that join nothing", () => {
    expect(removeInvisible("A\u202Ev\u200Ba\u2066\uFEFF\u200F")).toBe("Ava");
    expect(removeInvisible("\u200DSami\u200C \u200D Lee\u200D")).toBe("Sami  Lee");
    expect(removeInvisible(`${SRI.slice(0, 2)}\u200D\u200D\u200Dර`)).toBe("ශ\u0DCA\u200Dර");
    expect(removeInvisible("\u200D\u200C\u200D")).toBe("");
  });
});

describe("saved text", () => {
  it("cards and saved recipients keep Sinhala conjuncts and combined emoji", () => {
    const r = card({ recipientName: ` ${SRI} `, message: `${SRI}\n${FAMILY}` });
    expect(r.success && [r.data.recipientName, r.data.message]).toEqual([SRI, `${SRI}\n${FAMILY}`]);
    expect(createRecipientSchema.parse({ name: SRI }).name).toBe(SRI);
  });
  it("a name made only of invisible characters is still refused", () => {
    for (const n of ["\u200D", "\u200C\u200D", "\u200B \u200D", "\u202E"]) expect(card({ recipientName: n }).success).toBe(false);
  });
});
