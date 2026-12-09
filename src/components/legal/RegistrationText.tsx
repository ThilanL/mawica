import type { ReactNode } from "react";
import { Suspense } from "react";
import { connection } from "next/server";
import { registrationMode } from "@/modules/registration/mode";

/**
 * Policy wording that depends on MAWICA_REGISTRATION_MODE, a runtime setting: "public" shows `open`, invite (or unset) shows `invite`.
 * Read at request time (cacheComponents: the rest of the legal page stays prerendered; only this text streams in, in the same response).
 */
export async function RegistrationWording({ open, invite }: { open: ReactNode; invite: ReactNode }) {
  await connection();
  return <>{registrationMode() === "public" ? open : invite}</>;
}

export function RegistrationText(props: { open: ReactNode; invite: ReactNode }) {
  return (
    <Suspense fallback={null}>
      <RegistrationWording {...props} />
    </Suspense>
  );
}
