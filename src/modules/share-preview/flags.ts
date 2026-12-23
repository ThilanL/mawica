/**
 * Runtime switch for personalised sharing previews (SP2). Exactly "1" turns them on; anything else, including a missing or mistyped
 * value, gives every card the generic preview and performs no lookup for metadata. Turning it off is the first rollback step.
 */
export const sharePreviewsEnabled = (env: Record<string, string | undefined> = process.env) => env.MAWICA_SHARE_PREVIEWS === "1";
