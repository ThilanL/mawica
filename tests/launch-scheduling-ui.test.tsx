import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Public launch (free-only): scheduling is gated off because production has no delivery worker. Text-only checks (no screenshots).
vi.mock("next/navigation", async (importActual) => ({ ...(await importActual<typeof import("next/navigation")>()), useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }) }));

import { CreateWizard } from "@/components/create/CreateWizard";
import { Benefits } from "@/components/landing/Benefits";
import { SCHEDULING_GATES } from "@/modules/scheduling/flags";

const read = (p: string) => readFileSync(p, "utf8");

describe("scheduling launch gate (UI)", () => {
  it("is off in committed code", () => expect(SCHEDULING_GATES.newSchedules).toBe(false));
  it("the create wizard never renders the Schedule for later action, and a saved draft cannot restore it", () => {
    expect(renderToStaticMarkup(<CreateWizard />)).not.toMatch(/Schedule for later|Sign in to schedule/);
    const wiz = read("src/components/create/CreateWizard.tsx");
    expect(wiz).toContain("{SCHEDULING_GATES.newSchedules && <DeliveryChoice");
    expect(wiz).toContain('{mode === "later" && SCHEDULING_GATES.newSchedules ? (');
    expect(wiz).toContain('if (d.mode === "later" && SCHEDULING_GATES.newSchedules) setMode("later");');
    expect(wiz).toMatch(/<StandardPublish member=\{member\}[^\n]*onPublish=\{publish\}/); // immediate publish path is still wired
  });
  it("the homepage does not advertise scheduling", () => {
    const out = renderToStaticMarkup(<Benefits />);
    expect(out).not.toMatch(/Schedule for later|Deliver it right on time|daylight saving/i);
    expect(out).toContain("View in AR");
  });
  it("the About page makes no scheduling claim; the account page only links the list to people who already have schedules", () => {
    expect(read("src/app/(site)/about/page.tsx")).not.toMatch(/scheduled cards|daylight saving/i);
    const acct = read("src/app/(site)/account/page.tsx");
    expect(acct).toContain("SCHEDULING_GATES.newSchedules || (await db.scheduledDelivery.count({ where: { ownerId: user.id } })) > 0");
    expect(acct).toContain("{showScheduled && (");
  });
  it("the scheduled list keeps Cancel but hides Send now and Edit while the gate is off", () => {
    const list = read("src/components/schedule/ScheduledList.tsx");
    expect(list).toContain("{awaiting && SCHEDULING_GATES.newSchedules && <button");
    expect(list).toContain("{editable && SCHEDULING_GATES.newSchedules && <button");
    expect(list).toMatch(/\{editable && <button type="button" className=\{btn\} onClick=\{\(\) => \{ setError\(null\); setMode\("cancel"\); \}\}>Cancel schedule/);
  });
});
