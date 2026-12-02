# Mawica: E2A Stripe sandbox catalogue provisioning report

| | |
|---|---|
| Date | 2 December 2026 |
| Branch | `feature/stripe-e2-sandbox-integration` (from `main` `d9b8d84`, Phase 3 merged via PR #29) |
| Environment | Stripe **sandbox only**: Mawica sandbox, `acct_1UenarLaifZsdpf9`, AU, AUD, www.mawica.com |
| Scope (owner-approved) | 2 products and 3 prices: Mawica Premium Pass (AUD 2.99 one-time) and Mawica Plus (AUD 10 monthly, AUD 60 annually) |
| Result | **Provisioned and independently verified.** Nothing else was created. |
| Evidence | Text only (no screenshots). No secret value appears in this report, the terminal output it quotes, or the repository. |

## 1. Sequence
1. **Phase 3 closure.**
   - PR #29 merged as `d9b8d84`; CI #54 (PR) and #55 (main) both passed.
   - `main` fast-forwarded; the E2 branch was created from it.
   - Both stashes and all unrelated untracked files were preserved.
2. **Sandbox identity.**
   - The first replacement keys were found to belong to another account (…JjET) and were not used.
   - The owner chose dpf9 as authoritative (`STRIPE-E2-PREFLIGHT.md` §4–5).
   - The JjET keys remain untouched, pending a separate decision.
3. **Webhook secret.**
   - `STRIPE_WEBHOOK_SECRET` was refreshed from the dpf9 CLI login without being displayed.
   - It matches an active `stripe listen` (hash fingerprints); the listener was stopped afterwards.
4. **Keys.** The owner created Key A ("Mawica E2 Catalogue Setup") and Key B ("Mawica E2 Runtime") in dpf9. The final key preflight passed with **no STOP**:
   - the CLI, E1, Key A and Key B are all on dpf9, using the supported `GET /v1/account` for the CLI
   - CLI, E1 and Key B see the same newest Event
   - permissions match the approved matrix
5. **Refunds Read (§6 of the preflight document).** Key B's Refunds read comes through Stripe's combined "Charges and Refunds: Read" permission, which the owner approved. The owner confirmed in the Dashboard that the row is **Read, not Write**.
6. **Read-only plan run.** 2 products and 3 prices to create, 0 problems.
7. **Provisioning.** Run by the owner in their own terminal: Key A was entered as hidden input, passed only to the process, and unset afterwards. Output reported by the owner:
   - account guard: authoritative `acct_1UenarLaifZsdpf9`
   - created product `mawica_premium_pass`; price `mawica_premium_card_aud_v1`, AUD 2.99 one-time
   - created product `mawica_plus`; prices `mawica_plus_month_aud_v1` (AUD 10 monthly) and `mawica_plus_year_aud_v1` (AUD 60 annually)
   - `VERIFY E1 key sees …: yes` for both products
   - `summary: created=5, problems=0`; nothing updated, archived or deleted

## 2. Independent verification with the E1 read-only key
Retrieved by ID and lookup key with the E1 key (Products, Prices, Events: Read). This is a different key from the one that created the objects, so it also proves they are in the same account.

### Products
| ID | Name | Active | livemode | Metadata |
|---|---|---|---|---|
| `mawica_premium_pass` | Mawica Premium Pass | true | **false** | `mawica_product_key=premium_card`, `mawica_catalogue_version=v1`, `mawica_release_gate=E2` |
| `mawica_plus` | Mawica Plus | true | **false** | `mawica_product_key=plus`, `mawica_catalogue_version=v1`, `mawica_release_gate=E2` |

Neither product has a default price; prices are always resolved by lookup key.

### Prices
| Stripe ID | Lookup key | Product | Amount | Type / interval | Active | livemode |
|---|---|---|---|---|---|---|
| `price_1Ui8sJLaifZsdpf9Nsc3dP3v` | `mawica_premium_card_aud_v1` | `mawica_premium_pass` | 299 aud (AUD 2.99) | one_time | true | **false** |
| `price_1Ui8sKLaifZsdpf90ekoEQGw` | `mawica_plus_month_aud_v1` | `mawica_plus` | 1000 aud (AUD 10.00) | recurring, month × 1, licensed | true | **false** |
| `price_1Ui8sLLaifZsdpf9LfUjMuTD` | `mawica_plus_year_aud_v1` | `mawica_plus` | 6000 aud (AUD 60.00) | recurring, year × 1, licensed | true | **false** |

- All three prices are `billing_scheme=per_unit` and `tax_behavior=unspecified`. That is consistent with the approved policy: prices are final consumer prices and no tax is collected until obligations are confirmed.
- Each price carries metadata `mawica_catalogue_code` and `mawica_catalogue_version=v1`.

### Nothing else was created
| List (E1 key) | Count |
|---|---|
| Active products | **2** (`mawica_plus`, `mawica_premium_pass`) |
| Inactive products | 0 |
| Active prices | **3** |
| Inactive prices | 0 |
| Any live-mode object | none |

Corporate, Unlimited and Event were **not** provisioned. The E1 catalogue check reports:
- MATCH: `mawica_premium_card_aud_v1`, `mawica_plus_month_aud_v1`, `mawica_plus_year_aud_v1`
- MISSING (deferred, as intended): the five Corporate, Unlimited and Event lookup keys
- 0 with drift

## 3. Idempotency (no additional Stripe writes)
| Check | Result |
|---|---|
| Plan rerun (read-only) | MATCH for both products and all three prices; `created=0, problems=0` |
| `--apply --confirm E2A-CATALOGUE` rerun with the **read-only E1 key** in the provisioning slot | account guard passed, all five MATCH, `mode=apply, created=0, problems=0`. Because every object already matched, the apply path issued **no create request** (any write with that key would have been refused with 403, and none was reported) |

**Built-in duplicate protection:**
- fixed product IDs
- unique lookup keys that are never transferred
- deterministic idempotency keys
- a STOP on any existing object that differs from the catalogue
- no update, archive or delete code path (enforced by `tests/stripe-e2-preflight.test.ts`)

## 4. Gates and entitlements unchanged
| Gate | State |
|---|---|
| `PAYMENT_GATES` checkout, subscriptions, premiumPurchases, corporate, events, unlimited, livePayments | **all false** (`src/modules/billing/flags.ts`) |
| `ACCOUNT_GATES` selfServiceDeletion, customerRefundRequests | **false** (`src/modules/account/flags.ts`) |
| Catalogue `purchasable` | false for every entry |
| Application refund or money-movement calls | none in `src/` (test-enforced) |
| Runtime key | still the E1 read-only key; Key B is **not** configured |

- No application source file, migration or entitlement was changed in E2A.
- No customer, Checkout Session, subscription, payment or refund exists.

## 5. Key A was not persisted
Every check printed counts only; no value was displayed.

| Location | Result |
|---|---|
| `.env.local` | one key-shaped line, `STRIPE_SECRET_KEY`. It is the E1 key: its access pattern (Products and Events allowed, Customers denied) excludes both Key A and Key B. No `STRIPE_PROVISIONING_KEY` variable |
| `.env.example` | 0 |
| Working tree (excluding `node_modules`, `.next`, `.git`) | 0 files with key-shaped strings |
| Git history, all refs | 0 added lines with key-shaped strings |
| Session scratch files and background-task logs | 0 |
| `~/.zsh_history` and `~/.zsh_sessions` | 0 (the key was read with `read -s`, so it never appeared in a command line) |
| Environment of the verification shell | no `STRIPE_PROVISIONING_KEY` |

## 6. Regression and release validation
**Isolated database:** `mawica_test_e2a_20261202`, created fresh on the isolated local cluster (127.0.0.1:5433). All 17 migrations were applied with `prisma migrate deploy`. `mawica_test` and earlier test databases were untouched.

| Check | Result |
|---|---|
| Full test suite, **3 consecutive runs** | **854/854** each run (45 files), no cleanup between runs |
| New E2A tests (`tests/stripe-e2-preflight.test.ts`) | 10/10, included above |
| TypeScript (`next typegen` + `tsc --noEmit`) | clean |
| TypeScript, E2A scripts (strict, nodenext) | clean |
| ESLint, tracked files plus new E2A files | **0 errors**, 2 warnings that were already present (unchanged) |
| Prisma validate | schema valid |
| Production build (`npm run build`) | compiled successfully |
| Stripe secret scan (`scripts/scan-stripe-secrets.mjs`) | source: 1,027 files, 0 with secret patterns; client bundle: 130 files, 0 with keys, secrets or configured values |
| Git whitespace | `git diff --check` clean; new files have no trailing whitespace |

**Unrelated, untouched:** a repository-wide `npm run lint` reports 1,774 errors (and 21,649 warnings), **all inside the untracked `admin/` folder**, which is not part of this work and is not in git. Per-folder attribution: `admin`: 1,774 errors; every tracked folder: 0. `admin/` was not modified. CI lints a clean checkout, where `admin/` does not exist.

## 7. Revoking temporary Key A (owner, after accepting this report)
1. Open https://dashboard.stripe.com/acct_1UenarLaifZsdpf9/test/apikeys. Confirm the account picker shows **Mawica sandbox**.
2. Under **Restricted keys**, open the overflow menu (⋯) on **Mawica E2 Catalogue Setup**.
3. Choose **Expire key** (or **Delete key**, depending on the Dashboard version) with immediate effect, and confirm.
4. Do not touch **Mawica E2 Runtime** (Key B) or the existing E1 key.
5. Afterwards, the key preflight should report Key A as missing or refused if it is ever supplied again. No application configuration references Key A, so nothing else changes.

**Still open (owner decision):** the two keys in the other account (…JjET) were never used. Expire them in that account when convenient.

## 8. Files for the E2A commit (proposed, not committed)
Stage exactly these files:
```
git add STRIPE-E2-PREFLIGHT.md STRIPE-E2A-CATALOGUE-PROVISIONING-REPORT.md scripts/stripe-sandbox.mts scripts/stripe-key-preflight.mts scripts/stripe-e2a-provision.mts tests/stripe-e2-preflight.test.ts
```

**Do not stage:**
- `admin/`, `docs/ci/`, `docs/screenshots/catalogue/*.zip`, `storage/`, `tmp/` (unrelated, untracked)
- `.env.local` (ignored; holds the E1 key and the refreshed webhook secret)

**Proposed commit message** (no AI or Cursor attribution):
```
feat(billing): provision E2A Stripe sandbox catalogue with verified key preflight

- Authoritative sandbox acct_…dpf9 (AU, AUD) fixed in shared account guards;
  any other account is refused before a write
- Read-only key preflight: supported account check, shared-event proof,
  approved permission matrix (Key B Refunds Read via combined Charges and
  Refunds; Refunds Write unapproved)
- Idempotent catalogue provisioning: fixed product IDs, unique lookup keys,
  idempotency keys, stop on drift, no update/archive/delete path
- Provisioned in sandbox: Mawica Premium Pass (AUD 2.99) and Mawica Plus
  (AUD 10 monthly, AUD 60 annually); Corporate, Unlimited, Event deferred
- Tests for account guards, key classification, matrix and no money movement
- All purchasing gates remain disabled; no entitlement changes
```

## 9. E2B recommendation: **GO to plan E2B, once separately approved**
**Ready:**
- catalogue present and verified
- runtime key (Key B) created and verified on the authoritative sandbox with the approved least-privilege matrix
- webhook signing secret matches the local listener
- all gates off
- 854/854 tests

**Conditions before E2B implementation starts:**
1. The owner approves E2B and its scope (sandbox Checkout for the premium pass and Plus, verified-fact settlement, webhook processing).
2. Key A is expired (§7).
3. The owner swaps `STRIPE_SECRET_KEY` in `.env.local` from E1 to Key B when E2B begins. Keep the E1 key's value for rollback until E2B is verified.
4. This E2A work is committed (and pushed or merged as the owner decides) so E2B starts from a recorded baseline.

**Remaining production blockers:** unchanged (`STRIPE-E2-PREFLIGHT.md` §2). In particular, the staff refund-approval surface with server-side roles is needed before the E2 refund step, not before Checkout.
