"use client";

import { useState } from "react";
import { FilterChips, VideoLinkTile, useToday } from "@/components/catalogue/VideoTiles";
import { entryInSeason, matchesFilter, visibleFilters, type FilterOption } from "@/modules/templates/catalogue-filters";
import type { VideoCatalogueEntry } from "@/modules/templates/catalogue";
import { SectionHeading } from "./SectionHeading";

/**
 * The Standard video card collection on the homepage. Posters only (lazy); a clip downloads only when its preview is tapped.
 * `entries` are built on the server (availability.ts), so held cards and, in public builds, cards with unverified media rights never
 * appear: with no entries the section renders nothing and the homepage is unchanged. The catalogue data itself stays on the server.
 */
export function VideoCollection({ entries: offered }: { entries: readonly VideoCatalogueEntry[] }) {
  const [filter, setFilter] = useState<FilterOption["id"]>("all");
  const today = useToday();
  const entries = offered.filter((e) => entryInSeason(e, today));
  if (entries.length === 0) return null;
  const options = visibleFilters(entries);
  const shown = entries.filter((e) => matchesFilter(e, filter));
  return (
    <section id="video-cards" aria-labelledby="video-cards-title" className="mx-auto max-w-7xl scroll-mt-24 px-5 pb-24 sm:px-8 lg:pb-32">
      <SectionHeading id="video-cards-title" eyebrow="Video cards" title="A little film for every occasion" body="Birthdays, family, Christmas, New Year and the moments in between. Each AI-generated animation plays its own music, then opens to your message." />
      <div className="mt-10"><FilterChips options={options} value={filter} onChange={setFilter} label="Show video cards for" /></div>
      <p role="status" className="sr-only">{shown.length} video cards shown</p>
      <ul className="mt-10 grid grid-cols-2 gap-4 sm:grid-cols-3 sm:gap-5 lg:grid-cols-4 xl:grid-cols-5">
        {shown.map((e) => <VideoLinkTile key={e.key} entry={e} />)}
      </ul>
    </section>
  );
}
