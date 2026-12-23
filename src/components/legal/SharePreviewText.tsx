import type { ReactNode } from "react";
import { Suspense } from "react";
import { connection } from "next/server";
import { sharePreviewsEnabled } from "@/modules/share-preview/flags";

/**
 * Policy wording about personalised link previews, shown only while MAWICA_SHARE_PREVIEWS is on, so the policy never describes a feature
 * that is not offered. Read at request time, like RegistrationText.
 */
export async function SharePreviewWording({ on, off = null }: { on: ReactNode; off?: ReactNode }) {
  await connection();
  return <>{sharePreviewsEnabled() ? on : off}</>;
}

export function SharePreviewText(props: { on: ReactNode; off?: ReactNode }) {
  return (
    <Suspense fallback={null}>
      <SharePreviewWording {...props} />
    </Suspense>
  );
}
