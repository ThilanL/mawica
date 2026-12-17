# Security notes

## Client identification and rate limits (trust boundary)

Mawica's own rate limits are keyed by `HMAC(RATE_LIMIT_SALT, scope|clientIp)`, so they never store a raw IP. Better Auth's sign-in limiter is the exception: its `authRateLimit` rows hold the raw IP and sign-in path in `key`; the operator retention category `AUTH_RATE_LIMIT` deletes rows whose last request is more than 7 days old.

`X-Forwarded-For` is **client-controlled** unless a proxy we control rewrites it. Each proxy *appends*
the address it saw on the right, so only the rightmost `TRUSTED_PROXY_HOPS` entries were added by us.
`pickClientIp` (src/modules/security/client-hash.ts) therefore takes the entry `hops` places from the
**right** and ignores everything to its left. Spoofing the left side cannot change the bucket (tested).

| `TRUSTED_PROXY_HOPS` | Behaviour |
|---|---|
| `0` (default) | Forwarded headers ignored. All requests share one bucket. Fails closed (cannot be bypassed) but throttles every visitor together. Never launch like this. |
| `1` | One trusted proxy (Azure App Service front end). |
| `2` | Azure Front Door (or Application Gateway) in front of App Service. |

Missing/short/malformed header with `hops > 0` also falls into the shared bucket (fail closed).

### Azure App Service requirements (deployment blocker until verified on staging)
1. The App Service front end appends the connecting address (with port) to `X-Forwarded-For`. Confirm on a staging slot by sending `X-Forwarded-For: 1.2.3.4` yourself and logging what the app receives: the real client IP must be the rightmost entry.
2. Set `TRUSTED_PROXY_HOPS` to the real hop count (1, or 2 behind Front Door). A wrong number either lets spoofed values in (too low) or collapses everyone into one bucket (too high).
3. If using Front Door, restrict App Service access to it (access restriction by service tag `AzureFrontDoor.Backend` plus `X-Azure-FDID` header check). Otherwise clients can bypass Front Door and hit the origin directly.
4. A step-by-step staging verification (forged-header and second-network checks) is in [azure-readiness.md](azure-readiness.md) section 4.
5. This **cannot be verified locally** (there is no Azure proxy here). Only the parsing logic is tested. Status: **open deployment blocker**.

## Other controls
- Server-side zod validation, control/bidi character stripping, length limits, 4 KB body cap, honeypot.
- Text is rendered only as React text nodes (no `dangerouslySetInnerHTML`).
- Slugs: 12 chars, ~1.1e18 space, `nanoid` CSPRNG, unique index with retry.
- Rate limiting is a single atomic `INSERT .. ON CONFLICT` statement (tested with 40 parallel hits).
- Retention: rate-limit rows purged 24 h after expiry; reports 90 days (`npm run admin -- purge`).
- Removal: `npm run admin -- remove <slug> "reason"`. Card page, QR and report endpoints return 404 immediately; pages are never cached (`proxy.ts` gives a real HTTP 404).
- Database isolation: see docs/local-database.md; `src/lib/db-guard.ts` is enforced by the app, Prisma config and admin CLI.

## Accounts
See docs/accounts.md: deny-by-default auth route allowlist, per-IP/per-email/global OTP limits, Origin checks on all mutating routes, hashed codes, no secrets in logs or audit rows, and the UTC connection requirement for timestamptz.

## Container base image updates
The Dockerfile pins `public.ecr.aws/docker/library/node:24-bookworm-slim` (the AWS ECR Public mirror of the official image, which
avoids Docker Hub rate limits on CI runners) by its multi-arch image index digest. All three `FROM` lines use the same reference
(checked by `tests/pg2d-container-images.test.ts`). Pinning makes builds reproducible and ties the image-scan exception for Debian's
GnuTLS library (`.github/artifact-scan-allowlist.json`, `osPackages`) to exact bytes. The pin must not go stale:

- **Identify.** Dependabot (`.github/dependabot.yml`, Docker only, weekly) opens a pull request when the tag's digest changes. Also
  check by hand at least monthly, and at once for any Debian security advisory (DSA/DLA) affecting packages in the image:
  compare the pinned digest with the tag's current digest on the mirror and on Docker Hub (they must match).
- **Review.** The pull request runs every CI check. If Debian updated GnuTLS, the image scan reports the library again (its file
  hash, package version or findings no longer match the exception): that is intended. Re-verify before updating the exception:
  the new `libgnutls30` version in `var/lib/dpkg/status`; the `.deb` from Debian's archive, checked against the signed
  `InRelease` → `Packages` hashes; the library's SHA-256 inside the `.deb` equal to the image's; every reported key block present
  in that GnuTLS release's `lib/crypto-selftests-pk.c`. Then record the new path, version, hash and fingerprints, and nothing else.
- **Apply.** Merge only with all checks green, then rebuild and redeploy web, jobs and migrate together through the normal
  approved release (the image digests change even when the application does not).
