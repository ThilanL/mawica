// The ONE local database used for real Stripe sandbox windows (B5 and the consolidated window). Shared by the sandbox scripts so a
// script that writes or time-travels can prove it is pointed at that database and nowhere else (never dev, mawica_test or a test DB).
export const SANDBOX_DB = "mawica_e2b5_sandbox_20261202";
export const SANDBOX_PORT = "5433";
export const SANDBOX_HOSTS = ["127.0.0.1", "localhost"] as const;

/** True only for a loopback URL on the sandbox port whose database is exactly SANDBOX_DB. Never prints the URL. */
export function isSandboxDatabase(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return (SANDBOX_HOSTS as readonly string[]).includes(u.hostname) && u.port === SANDBOX_PORT && u.pathname.slice(1) === SANDBOX_DB;
  } catch {
    return false;
  }
}
