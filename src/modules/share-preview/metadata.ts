import "server-only";
import type { Metadata, ResolvedMetadata } from "next";
import { SITE_NAME } from "@/lib/site";
import { restoreLockActive } from "@/modules/account/restore-lock";
import { ART_VERSION, IMAGE_SIZE } from "./artwork";
import { GENERIC_COPY } from "./copy";
import { sharePreviewsEnabled } from "./flags";
import { getPublicSharePreview } from "./service";

type Images = NonNullable<ResolvedMetadata["openGraph"]>["images"];

/** The settings' words and picture, or the generic ones. A failed lookup never breaks the card: it only means the generic preview. */
async function previewFor(slug: string, generic: Images | undefined): Promise<{ title: string; description: string; images: Images | undefined }> {
  const plain = { title: GENERIC_COPY.title, description: GENERIC_COPY.description, images: generic };
  if (!sharePreviewsEnabled() || restoreLockActive()) return plain;
  try {
    const p = await getPublicSharePreview(slug);
    if (!p) return plain;
    // The version changes with the owner's choice, so an app that keeps pictures by address fetches the new one.
    return { title: p.copy.title, description: p.copy.description, images: [{ url: `/c/${slug}/preview/${p.version}-${ART_VERSION}.jpg`, ...IMAGE_SIZE, alt: p.copy.imageAlt, type: "image/jpeg" }] };
  } catch {
    console.error("share preview lookup failed; using the generic preview"); // no slug or names in logs
    return plain;
  }
}

/**
 * Link-preview tags for /c/[slug]. Next.js replaces `openGraph` and `twitter` as a whole, so every field is repeated here, and the layout's
 * generic image is passed in (`generic`) for cards without settings. The page's own <title> stays generic on purpose, so
 * names do not end up in browser history or tabs.
 */
export async function cardMetadata(slug: string, generic: Images | undefined): Promise<Metadata> {
  const { title, description, images } = await previewFor(slug, generic);
  const url = `/c/${slug}`;
  const shared = { title, description, ...(images?.length ? { images } : {}) };
  return {
    alternates: { canonical: url },
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en_AU", url, ...shared },
    twitter: { card: "summary_large_image", ...shared },
  };
}
