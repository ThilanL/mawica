import { restoreLockActive, restoreLockedResponse } from "@/modules/account/restore-lock";
import { sharePreviewsEnabled } from "@/modules/share-preview/flags";
import { previewImage } from "@/modules/share-preview/image";
import { getPublicSharePreview } from "@/modules/share-preview/service";

const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
/** <settings version>-<artwork version>.jpg */
const FILE_RE = /^([1-9]\d{0,8})-[1-9]\d{0,3}\.jpg$/;

/**
 * The picture in a card's link preview. The card's state is read on every request, so a removed card or an address from before the owner
 * changed their choice is a 404 at once (messaging apps may still keep a copy they already have). Read-only: a crawler's visit changes
 * nothing. Accepts no text and no address from the caller.
 */
export async function GET(request: Request, ctx: { params: Promise<{ slug: string; file: string }> }) {
  if (restoreLockActive()) return restoreLockedResponse(); // OL-30
  if (!sharePreviewsEnabled()) return notFound();
  const { slug, file } = await ctx.params;
  const version = FILE_RE.exec(file)?.[1];
  if (!version) return notFound();
  const preview = await getPublicSharePreview(slug);
  if (!preview || preview.version !== Number(version)) return notFound();
  const image = await previewImage(preview);
  const headers: Record<string, string> = {
    "Content-Type": "image/jpeg",
    "Cache-Control": image.final ? "public, no-cache" : "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline",
    ...(image.final ? { ETag: image.etag } : {}),
  };
  if (image.final && request.headers.get("if-none-match") === image.etag) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(image.data), { headers: { ...headers, "Content-Length": String(image.data.length) } });
}
