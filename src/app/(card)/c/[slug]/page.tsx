import type { Metadata, ResolvingMetadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArButton } from "@/components/cards/ArButton";
import { isArKey } from "@/components/cards/arSupport";
import { CardMusicPlayer } from "@/components/cards/CardMusicPlayer";
import { CardPlayer } from "@/components/cards/CardPlayer";
import { ModelCredits } from "@/components/cards/ModelCredits";
import { ReportCard } from "@/components/cards/ReportCard";
import { getPublishedCard } from "@/modules/cards/service";
import { restoreLockActive } from "@/modules/account/restore-lock";
import { resolveEffectiveMusic } from "@/modules/music/catalogue";
import { getTemplate, holowishTemplates, isAnyTemplateKey, isHoloWishTemplateKey, isVideoTemplateKey } from "@/modules/templates/registry";
import { HoloWishExperience } from "@/components/cards/holowish/HoloWishExperience";
import { holoPlaybackInfo } from "@/modules/holowish/playback";
import { holoCardVisible } from "@/modules/holowish/access";
import { holoCameraViewOn } from "@/modules/holowish/camera-view";
import { cardMetadata } from "@/modules/share-preview/metadata";

// Generic unless the switch is on AND the card's owner chose otherwise (src/modules/share-preview). Read-only: a crawler changes nothing.
export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }, parent: ResolvingMetadata): Promise<Metadata> {
  const { slug } = await params;
  return cardMetadata(slug, (await parent).openGraph?.images);
}

// No loading.tsx on purpose: it would stream a spinner first and put the card in a hidden, JS-swapped block,
// breaking the no-JavaScript experience. The lookup is one indexed query, so the document arrives complete.
// Blocking (non-streamed) route on purpose: the lookup is a single indexed query and
// blocking lets removed/unknown cards return a real HTTP 404 instead of a streamed 200.
export const instant = false;

export default async function CardPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (restoreLockActive()) notFound(); // OL-30 defence in depth: src/proxy.ts already answers 503 while the restore lock is on
  // Uncached lookup before any Suspense boundary: removed cards give a real 404, never a stale page.
  const card = await getPublishedCard(slug);
  if (card && isHoloWishTemplateKey(card.templateKey)) {
    // HoloWish (HW4-B6): the HoloDock recipient experience. Needs its verified video and a viewer who may watch it
    // (anyone with the link; in the private production pilot only the pilot account), otherwise a real 404 (also answered in src/proxy.ts).
    if (card.media?.kind !== "HOLO_VIDEO" || !(await holoCardVisible(slug))) notFound();
    const playback = await holoPlaybackInfo(card.media.id);
    if (!playback) notFound();
    const t = holowishTemplates[card.templateKey];
    return (
      <main className="bg-midnight">
        <HoloWishExperience
          cameraView={holoCameraViewOn()}
          card={{ mediaId: playback.mediaId, slug: card.slug, recipientName: card.recipientName, senderName: card.senderName, message: card.message, greeting: t.greeting, premium: t.tier === "PREMIUM", playback: { holo: playback.holo, light: playback.light, flat: playback.flat, durationMs: playback.durationMs, hasAudio: playback.hasAudio } }}
          footer={<><Link href="/create" className="text-ivory/70 underline underline-offset-4 hover:text-ivory">Make your own</Link><ReportCard slug={card.slug} /></>}
        />
      </main>
    );
  }
  if (!card || !isAnyTemplateKey(card.templateKey)) notFound();
  const music = resolveEffectiveMusic(card.musicTrackId, card.templateKey);

  if (isVideoTemplateKey(card.templateKey)) {
    // Standard video card: the clip carries its own soundtrack (no background music player), and the message opens below the frame,
    // so the page footer sits in normal flow under the card instead of over it.
    return (
      <div className="flex h-dvh flex-col bg-[#170f24]">
        <main className="mx-auto min-h-0 w-full max-w-xl flex-1">
          <CardPlayer card={{ templateKey: card.templateKey, recipientName: card.recipientName, senderName: card.senderName, message: card.message, media: null }} />
        </main>
        <footer className="flex shrink-0 items-center justify-center gap-4 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <Link href="/create" className="text-sm text-ivory/70 underline underline-offset-4 hover:text-ivory">Make your own</Link>
          <ReportCard slug={card.slug} />
        </footer>
      </div>
    );
  }

  return (
    <div className="relative h-dvh bg-midnight">
      <CardPlayer card={{ templateKey: card.templateKey, recipientName: card.recipientName, senderName: card.senderName, message: card.message, media: card.media?.kind === "IMAGE" && card.media.width && card.media.height ? { kind: "image", src: `/api/media/${card.media.id}`, width: card.media.width, height: card.media.height } : null }} />
      <CardMusicPlayer key={music.track?.id ?? "silent"} track={music.track} />
      {isArKey(card.templateKey) && (
        // Beside Replay. AR on Android (WebXR) and iPhone (Quick Look), a QR hand-off on computers, help in in-app browsers; nothing on other phones. AR code loads only on tap.
        <div className="absolute right-[6.75rem] top-3 z-20">
          <ArButton card={card.templateKey} wish={{ name: card.recipientName, greeting: getTemplate(card.templateKey).greeting, message: card.message, sender: card.senderName }} slug={card.slug} />
        </div>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-2 z-20 flex flex-col items-center gap-1 px-4 pb-[env(safe-area-inset-bottom)]">
        {/* CC BY 4.0 attribution for third-party models in this card's scene and AR files (snow globe). */}
        <ModelCredits templateKey={card.templateKey} className="pointer-events-auto max-w-xl text-center" />
        <div className="flex items-center justify-center gap-4">
          <Link href="/create" className="pointer-events-auto text-sm text-ivory/70 underline underline-offset-4 hover:text-ivory">Make your own</Link>
          <span className="pointer-events-auto"><ReportCard slug={card.slug} /></span>
        </div>
      </div>
    </div>
  );
}
