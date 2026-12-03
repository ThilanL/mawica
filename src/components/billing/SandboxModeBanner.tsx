/**
 * Staging-only "Sandbox Mode" banner with a collapsible Stripe test-card guide (owner request, 3 December 2026). Rendered only when the
 * server's `stagingSandboxModeFor(user)` is true (staging deployment, purchase window open, allowlisted test user); never locally or in
 * production. Display only: no script, no state, no link that starts a payment. The numbers are Stripe's public sandbox test cards.
 */
const CARDS: readonly { label: string; number: string; note: string }[] = [
  { label: "Payment succeeds", number: "4242 4242 4242 4242", note: "Visa, no authentication" },
  { label: "Australian card succeeds", number: "4000 0003 6000 0006", note: "Visa (AU)" },
  { label: "Declined", number: "4000 0000 0000 0002", note: "generic decline" },
  { label: "Declined: insufficient funds", number: "4000 0000 0000 9995", note: "" },
  { label: "3D Secure required", number: "4000 0027 6000 3184", note: "complete or fail the authentication on the test page" },
  { label: "Renewal fails later", number: "4000 0000 0000 0341", note: "first payment succeeds; later off-session charges fail" },
];

export function SandboxModeBanner() {
  return (
    <aside aria-label="Sandbox mode" className="rounded-2xl border border-[#d97706]/40 bg-[#fff7e6] px-5 py-4 text-sm text-[#7c4a03]">
      <p className="font-semibold">Sandbox Mode — No real money will be charged.</p>
      <p className="mt-1">Staging test environment. Payments go to Stripe&rsquo;s sandbox only.</p>
      <details className="mt-3">
        <summary className="cursor-pointer font-semibold underline underline-offset-4">Test-payment guide</summary>
        <p className="mt-3">Use any future expiry date (for example 12/30), any 3-digit CVC and any name and postcode.</p>
        <ul className="mt-3 space-y-2">
          {CARDS.map((c) => (
            <li key={c.number}>
              <span className="font-semibold">{c.label}:</span> <code className="rounded bg-white/70 px-1.5 py-0.5 font-mono">{c.number}</code>
              {c.note && <span className="text-[#7c4a03]/80"> ({c.note})</span>}
            </li>
          ))}
        </ul>
      </details>
    </aside>
  );
}
