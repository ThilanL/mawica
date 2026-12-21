import { holowishTemplates, type HoloWishTemplateKey } from "@/modules/templates/registry";

/**
 * Interim recipient view for a published HoloWish card (HW4-B5). Plays the verified conventional rendition (flat.mp4) with its poster,
 * both through the authorised same-origin delivery route. The hologram player (holo.mp4 / holo-light.mp4, HoloDock) is HW4-B6 and is NOT
 * built here. No autoplay with sound: the recipient presses play. Works without JavaScript (native controls).
 */
export function HoloWishInterimCard({ card }: { card: { templateKey: HoloWishTemplateKey; recipientName: string; senderName: string; message: string; mediaId: string; width: number | null; height: number | null } }) {
  const t = holowishTemplates[card.templateKey];
  const src = (name: string) => `/api/holowish/media/${card.mediaId}/${name}`;
  const aspect = card.width && card.height ? `${card.width} / ${card.height}` : "9 / 16";
  return (
    <article className="mx-auto flex w-full max-w-md flex-col items-center gap-5 px-5 py-8 text-center text-ivory">
      <p className="text-xs uppercase tracking-[0.25em] text-gold/80">{t.greeting}</p>
      <h1 className="font-display text-3xl">For {card.recipientName}</h1>
      <div className="w-full overflow-hidden rounded-3xl bg-black shadow-[0_0_60px_rgba(212,175,55,0.18)]" style={{ aspectRatio: aspect, maxHeight: "70dvh" }}>
        <video className="h-full w-full object-contain" controls playsInline preload="metadata" poster={src("poster.webp")}>
          <source src={src("flat.mp4")} type="video/mp4" />
          Your browser can&apos;t play this video.
        </video>
      </div>
      {card.message && <p className="whitespace-pre-line text-base leading-relaxed text-ivory/90">{card.message}</p>}
      <p className="text-sm text-ivory/70">From {card.senderName}</p>
    </article>
  );
}
