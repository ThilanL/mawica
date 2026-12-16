/**
 * Pure catalogue filter helpers, safe for client bundles: no registry or catalogue data imports (entries arrive as props).
 * A filter is offered only when at least one card in the list belongs to it.
 */
import { CATALOGUE_FILTER_IDS, CATALOGUE_FILTER_LABELS, type CatalogueFilterId } from "./video-types";

export type FilterableEntry = { filters: readonly CatalogueFilterId[] };
export type FilterOption = { id: "all" | CatalogueFilterId; label: string; count: number };

/** "All Cards" first, then only the filters that have cards (no empty categories). */
export function visibleFilters(entries: readonly FilterableEntry[], extraAll = 0): FilterOption[] {
  const out: FilterOption[] = [{ id: "all", label: "All Cards", count: entries.length + extraAll }];
  for (const id of CATALOGUE_FILTER_IDS) {
    const count = entries.filter((e) => e.filters.includes(id)).length;
    if (count > 0) out.push({ id, label: CATALOGUE_FILTER_LABELS[id], count });
  }
  return out;
}

/** Season window check on an entry's dates (UTC calendar days), for the browser after hydration. No dates: always in season. */
export type SeasonedEntry = { season: { availableFrom?: string; availableUntil?: string } | null };
export function entryInSeason(e: SeasonedEntry, today: Date | null): boolean {
  if (!today || !e.season) return true; // the server render has no clock: it shows the card; publishing re-checks the date
  const d = today.toISOString().slice(0, 10);
  return !(e.season.availableFrom && d < e.season.availableFrom) && !(e.season.availableUntil && d > e.season.availableUntil);
}

export const matchesFilter = (e: FilterableEntry, f: FilterOption["id"]) => f === "all" || e.filters.includes(f);
