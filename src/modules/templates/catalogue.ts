/**
 * Browsable STANDARD catalogue: the six scene cards plus every video card that is selectable right now (availability.ts).
 * Premium cards are not part of this list: they keep their own tiles in the creator (unchanged).
 * Filters come from each card's category + tags; a filter is offered only when at least one card in the list belongs to it.
 */
import { isVideoTemplateKey, templates, TEMPLATE_KEYS, type TemplateKey } from "./registry";
import { selectableVideoKeys, type AvailabilityContext } from "./availability";
import { videoCardData } from "./video-catalogue.data";
import { CATALOGUE_FILTER_IDS, type CatalogueFilterId, type VideoCardData } from "./video-types";

type Base = { key: string; title: string; occasion: string; description: string; filters: CatalogueFilterId[] };
export type SceneCatalogueEntry = Base & { kind: "scene"; key: TemplateKey };
export type VideoCatalogueEntry = Base & {
  kind: "video";
  poster: { src: string; width: number; height: number };
  /** Muted catalogue preview: the light rendition when there is one (a small tile never needs the full-quality file). */
  previewSrc: string;
  durationSec: number;
  embeddedYear: number | null;
  season: VideoCardData["season"];
};
export type CatalogueEntry = SceneCatalogueEntry | VideoCatalogueEntry;

const SCENE_FILTERS: Record<"Christmas" | "New Year", CatalogueFilterId> = { Christmas: "christmas", "New Year": "new-year" };

export function videoCardFilters(v: Pick<VideoCardData, "category" | "tags">): CatalogueFilterId[] {
  const ids = new Set<CatalogueFilterId>([v.category]);
  for (const t of v.tags) if ((CATALOGUE_FILTER_IDS as readonly string[]).includes(t)) ids.add(t as CatalogueFilterId);
  return CATALOGUE_FILTER_IDS.filter((id) => ids.has(id));
}

export function videoEntry(v: VideoCardData): VideoCatalogueEntry {
  return {
    kind: "video", key: v.key, title: v.title, occasion: v.occasion, description: v.description, filters: videoCardFilters(v),
    poster: { src: v.asset.poster.src, width: v.asset.poster.width, height: v.asset.poster.height },
    previewSrc: v.asset.light?.src ?? v.asset.video.src, durationSec: v.asset.durationSec, embeddedYear: v.embeddedYear, season: v.season ?? null,
  };
}

export function browseCatalogue(ctx: AvailabilityContext): CatalogueEntry[] {
  const scenes: SceneCatalogueEntry[] = TEMPLATE_KEYS.map((k) => ({
    kind: "scene", key: k, title: templates[k].title, occasion: templates[k].occasion, description: templates[k].description, filters: [SCENE_FILTERS[templates[k].occasion]],
  }));
  const videos = selectableVideoKeys(ctx).map((k) => videoEntry(videoCardData[k as keyof typeof videoCardData]));
  return [...scenes, ...videos];
}

export { entryInSeason, matchesFilter, visibleFilters, type FilterOption } from "./catalogue-filters";

/**
 * Display entries for video keys the SERVER decided may be offered (availability.ts offeredVideoKeys). Anything not "available" is
 * dropped again here, so a held key can never become a tile. Season windows are applied by the browser (entryInSeason).
 */
export function videoEntriesFor(keys: readonly string[]): VideoCatalogueEntry[] {
  return keys.filter(isVideoTemplateKey).map((k) => videoCardData[k]).filter((v) => v.status === "available").map(videoEntry);
}
