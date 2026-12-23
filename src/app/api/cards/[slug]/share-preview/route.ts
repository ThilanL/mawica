import { authorize, errorResponse, json, readJson, zodErrors } from "@/modules/scheduling/http";
import { sharePreviewsEnabled } from "@/modules/share-preview/flags";
import { sharePreviewSchema } from "@/modules/share-preview/schema";
import { readOwnSharePreview, saveOwnSharePreview } from "@/modules/share-preview/service";

type Ctx = { params: Promise<{ slug: string }> };

/** How the signed-in owner's own card looks when its link is shared. Another account's card answers exactly like an unknown one. */
export async function GET(request: Request, ctx: Ctx) {
  if (!sharePreviewsEnabled()) return json({ error: "Not found" }, 404);
  const a = await authorize(request, { mutating: false, bucket: "share-read", limit: 240 });
  if ("response" in a) return a.response;
  try {
    const own = await readOwnSharePreview(a.user.id, (await ctx.params).slug);
    return own ? json(own) : json({ error: "Not found" }, 404);
  } catch (e) { return errorResponse(e); }
}

/** Saves the owner's choice. This is how a card shared before previews existed is opted in; nothing opts it in by itself. */
export async function PUT(request: Request, ctx: Ctx) {
  if (!sharePreviewsEnabled()) return json({ error: "Not found" }, 404);
  const a = await authorize(request, { mutating: true, bucket: "share-write", limit: 60 });
  if ("response" in a) return a.response;
  const b = await readJson(request, 2048);
  if ("response" in b) return b.response;
  const parsed = sharePreviewSchema.safeParse(b.body);
  if (!parsed.success) return json({ errors: zodErrors(parsed.error) }, 400);
  try {
    await saveOwnSharePreview(a.user.id, (await ctx.params).slug, parsed.data);
    return json({ ok: true });
  } catch (e) { return errorResponse(e); }
}
