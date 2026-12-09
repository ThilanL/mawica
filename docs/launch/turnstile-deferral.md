# Turnstile deferral at launch (owner decision, 10 December 2026)

Status: **draft for owner approval**. Nothing here is deployed until the owner approves the PR, the rebuild and the release candidate.

## Decision

Cloudflare Turnstile is deferred for the free-first public release. It returns as a post-launch security improvement. Every other sign-in, abuse-prevention and moderation control stays in force.

## The switch: `TURNSTILE_ENABLED`

| Value (web app setting) | Effect |
|---|---|
| unset, `1`, or anything except exactly `0` | **On (default).** The check runs whenever the site key and secret are configured. Production public registration *requires* it: without keys, no code is sent (503). Strict fail-closed: a Cloudflare error, an HTTP error, a timeout or a network error is a failure, never a pass. |
| exactly `0` | **Off (deferred).** No widget on `/sign-in`, no siteverify call, and public registration does not require Turnstile. Every other control below still applies. |

- **Server-only.** It is read from the container environment. No request body field, header or cookie can change it; a test sends `turnstileEnabled:false`, `TURNSTILE_ENABLED:"0"`, matching headers and a cookie, and still gets 400.
- **Set only by an approved deployment:** `prod.sh … TURNSTILE=off|on` becomes the `app.json` parameter `turnstileEnabled`, then the env `TURNSTILE_ENABLED`. When unset, the live value is carried forward, so an unrelated `web` run never flips it. `prod.sh` prints the state on every run.
- **The Turnstile code, site key and Key Vault secret wiring stay in place** for reactivation.
- **Diagnostic:** each check logs one line, `{"event":"turnstile.verify","outcome","reason","errorCodes","ms"}`. It contains fixed codes only, never the token, secret, IP, hostname value or email address. While Turnstile is off, the line says `outcome:"disabled"`, which also gives a count of sign-in code requests.

## Controls that remain (verified in code at `3f652fd` + this PR)

| Control | Where | Setting |
|---|---|---|
| Per-address send limit | auth route | 5 code requests per address per hour |
| Per-IP and per-network limits | auth route; Better Auth | 20/h per IP; 60/h per /24 (IPv4) or /48 (IPv6); Better Auth 3 per minute per IP on send, 5 per minute on verify |
| Global send limit | auth route | 1,000 code requests per hour across the site |
| Email cost protection | email service | external provider capped at 20 per minute and 80 per hour, for all email purposes together; excess is refused (`rate_limited`) |
| OTP expiry, single use, attempts | Better Auth emailOTP | 6 digits, 5 minutes, 3 attempts, stored hashed, consumed on use; 20 verify attempts per address per hour |
| No account enumeration | auth route | uninvited, invalid-looking and unknown addresses all get the same neutral answer; no code is stored |
| 18+ and Terms/Privacy | auth route (server) and form | `eligibilityConfirmed:true` is required before any limit, email or check; the profile records `termsAcceptedAt` |
| Session security | Better Auth | secure, prefixed cookies; trusted origins only; 14-day sessions; deleted or suspended accounts cannot get a session |
| Welcome-credit abuse | wallet | one welcome credit per mailbox identity: `+tags` dropped, Gmail dots and googlemail folded; a tombstone survives account deletion |
| Card creation and publishing | `/api/cards` | per-client attempt limit and per-user publish limit; media uploads limited per user per hour and day, and per IP per day |
| Moderation and reporting | `/api/cards/[slug]/report`, ops CLI | rate-limited reports, a notice to `hello@mawica.com`, operator `reports list` and suspend |
| Emergency stop | `prod.sh` | **`EMAIL=off` stops ALL outbound email, sign-in codes included** (`MAWICA_DISABLE_EXTERNAL_EMAIL=1`: every code request answers 503 and no code is stored; tested in `tests/auth-email.test.ts`). `REGISTRATION=invite` closes public registration (allowlist only). (The app also refuses every new code if the mode setting is ever invalid.) Rollback with `promote <previous revision>` takes seconds |
| **Abnormal sign-in alert (new in this PR)** | `app.json` `alert-mawica-prd-auth-abuse` (with `ALERTS=yes`) | in 15 minutes: more than 30 sign-in code emails, **any** refusal by the global email cap, or more than 50 failed Turnstile checks; email to the alert address |

### Residual risk without Turnstile (owner to accept)

- **Automated sign-up abuse within the limits.** A bot rotating addresses and networks can request codes until the global caps bite: 80 emails an hour, so about 1,900 a day at most. That bounds the email cost, but legitimate users would see "try again" while the cap is exhausted. The new alert fires on the first refusal; the response is to roll back or close registration (`REGISTRATION=invite`).
- **Fake accounts need a working mailbox.** An account exists only after the 6-digit code is entered. The welcome credit is limited to one per mailbox identity, and nothing purchasable exists (payments, subscriptions and scheduled delivery stay off).
- Nothing in the free-first release makes mass account creation profitable; the main cost is email volume, which is capped.

## Emergency stop procedure (owner; about 5 minutes)

1. Create a new revision with email off, at 0%. It is the same image, with no rebuild.
   ```bash
   APPROVED=yes EMAIL=off <the usual settings> infra/production/prod.sh web <live tag>
   ```
2. Promote that revision; from then on no code or other email is sent.
   ```bash
   APPROVED=yes infra/production/prod.sh promote <new revision>
   ```
   Existing sessions keep working. Sign-in for new sessions pauses.
3. Restore with `EMAIL=on` (a new revision, then promote it), or promote the previous revision.

Faster, if the abuse is tied to the new release: roll back with `promote <previous revision>`, which takes seconds.

## Incident record (Stage B, 9 Dec 2026, preserved for post-launch remediation)

- A valid Turnstile token was rejected (400 `CHALLENGE_FAILED`) on candidate `ca-mawica-prd--0000003`. Production was rolled back to `ca-mawica-prd--media51be`.
- **Evidence:** the Key Vault secret `turnstile-secret-key` has one current version, created 2026-12-09 05:07:58 UTC. The later "rotation" store at 10:44:53 created no new version (identical value). Leading hypothesis: the stored value predates the Cloudflare rotation, so siteverify answers `invalid-input-secret`.
- **Not confirmed:** the diagnostic `tmp/turnstile-secret-check.sh` (main checkout, untracked) was not run, by owner decision.
- Full details are in `docs/launch/candidate-acceptance-3f652fdb289d.md`, "Stage B incident".

## Reactivation plan (post-launch, owner approval at each step)

1. Store the current Cloudflare secret (`ROTATE_TURNSTILE=yes prod.sh turnstile-secret`). Confirm a **new** Key Vault version exists (its `updated` time has changed), and run the secret check: expect `invalid-input-response`.
2. `prod.sh web <tag> TURNSTILE=on` creates a new revision at 0%. Then promote and test a valid token (expect a `turnstile.verify` line with `outcome:"pass"`), plus a forged token, a missing token, an expired token and a replay.
3. The `turnstile.verify` lines show the exact Cloudflare error codes if anything fails. Roll back with `TURNSTILE=off` or `promote` the previous revision.
4. Follow-up hardening: `prod.sh turnstile-secret` should STOP when no new Key Vault version was written.
