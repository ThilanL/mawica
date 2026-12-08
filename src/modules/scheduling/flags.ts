/**
 * Scheduling feature gate (public launch, free-only). A code constant, not an environment variable: turning it on is a reviewed code
 * change that needs the owner's approval once a delivery worker runs in production. With it off, nothing NEW can be scheduled
 * (create, reschedule and "send now" confirmation refuse with 404) and the entry points are hidden. Listing and cancelling existing
 * schedules keep working, so any held credit can still be released. The scheduling services themselves are complete and unchanged.
 */
export const SCHEDULING_GATES = Object.freeze({
  /** Creating, rescheduling or confirming a scheduled delivery (needs the delivery worker in production). */
  newSchedules: false,
} as const);

/** Single read point, so tests of the (complete) scheduling engine can open the gate with vi.mock. */
export function schedulingOpen(): boolean {
  return SCHEDULING_GATES.newSchedules;
}
