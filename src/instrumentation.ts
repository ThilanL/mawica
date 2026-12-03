import type { Instrumentation } from "next";

/**
 * Server error reporting (soft-launch readiness B5). One structured console line per server error, collected by Container Apps into Log
 * Analytics; the production alert `alert-mawica-prd-server-errors` (infra/production/app.json) counts lines with scope "server_error".
 * No third-party service and no new dependency. Privacy: the route TEMPLATE (e.g. /c/[slug]) is logged, never the concrete path, query,
 * headers, cookies or body; the message is shortened and email addresses and long token-like strings are masked.
 */
export function describeServerError(
  err: unknown,
  request: { method: string },
  context: { routePath: string; routeType: string },
): Record<string, string | undefined> {
  const name = err instanceof Error ? err.name : typeof err;
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw
    .replace(/[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}/g, "<email>")
    .replace(/[A-Za-z0-9_\-]{32,}/g, "<redacted>")
    .slice(0, 200);
  const digest = typeof err === "object" && err !== null && "digest" in err ? String((err as { digest: unknown }).digest).slice(0, 64) : undefined;
  return { scope: "server_error", route: context.routePath, routeType: context.routeType, method: request.method, name, message, digest };
}

export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  console.error(JSON.stringify(describeServerError(err, request, context)));
};
