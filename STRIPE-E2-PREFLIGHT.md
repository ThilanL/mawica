# Mawica: E2 preflight (restricted keys and production readiness register)

| | |
|---|---|
| Status | Prepared 2 December 2026 with the Phase 3 consolidated PR ([ThilanL/mawica#29](https://github.com/ThilanL/mawica/pull/29)). **Not committed. No keys created.** |
| Approved E2 policies | Account deletion: immediate subscription cancellation. Normal cancellation: at period end. No unintended proration or refunds. Verified provider confirmation is required; an unconfirmed cancellation stays an open matter. Payments after deletion are reconciled. Deleted accounts are never reactivated. Refunds: support submits; finance or owner approves; moderation has no refund authority. Each approval records actor, amount, reason, evidence and coverage decision. Verified settlement is required before completion. No automatic refunds. Staff authorisation is enforced server-side in production. |

## 1. Restricted key matrix

**Rules:**
- Restricted `rk_test_` keys only, in the "Mawica sandbox" account. No full-access (`sk_`) keys; the app already refuses `sk_` and live keys.
- Write includes Read. Every resource not listed is **None**.
- The owner creates the keys manually and enters them directly into the environment or Key Vault. Values never appear in chat, reports or logs.

**Dashboard labels:** Stripe groups permissions by category (Core, Billing, Checkout, Webhook, …), and labels can differ slightly between Dashboard versions. Match each row by resource name. One label varies: refunds appear either as **Refunds** or inside a combined **Charges and Refunds** row. In the combined case, Key B needs that row at Write.

### Key E1: existing read-only key (keep unchanged)
| Resource | Access |
|---|---|
| Products | Read |
| Prices | Read |
| Events | Read |

Keep it for the E1 catalogue and health checks until Key B is proven. Retire it in favour of Key B only by a separate decision.

### Key A: catalogue provisioning (one-off, owner-held, never deployed)
| Resource (Dashboard name) | Access | Why | E2 operation | Can stay off until later? |
|---|---|---|---|---|
| Products | **Write** | create the premium pass and Plus products once, with metadata and lookup keys | catalogue provisioning script, run by the owner | needed at the first E2 step |
| Prices | **Write** | AUD 2.99 one-off; Plus AUD 10 monthly and AUD 60 yearly, by lookup key | catalogue provisioning | needed at the first E2 step |
| Customer portal | **Write** | configure the Portal once: allowed features, no plan switching beyond policy, cancellation at period end, no proration | Portal configuration | yes: off until the Portal step |
| Webhook Endpoints | **Write** | register the sandbox endpoint and its event list once | webhook registration (the signing secret goes straight to the owner's vault) | yes: until the endpoint is deployed; can also be done by hand in the Dashboard (then this row stays **None**) |
| Everything else | None | least privilege | | |

**After use:** Key A is revoked, or kept disabled in the owner's password manager. It is never stored in the app's environment or Key Vault.

### Key B: payment runtime (application, Key Vault)
| Resource (Dashboard name) | Access | Why | E2 operation | Can stay off until later? |
|---|---|---|---|---|
| Products | Read | resolve products by id and metadata; catalogue drift check | Checkout creation, reconciliation | no |
| Prices | Read | resolve prices by lookup key; refuse a price that differs from the catalogue | Checkout creation | no |
| Customers | **Write** | one classic Customer per wallet; set metadata `mawica_wallet_id` | first Checkout per wallet | no |
| Checkout Sessions | **Write** | hosted Checkout for the premium pass (payment) and Plus (subscription) | purchase flow (gated, sandbox) | no |
| Customer portal | **Write** | create Portal sessions only (configuration stays with Key A) | members manage cards and cancel at period end | yes: until the Portal step |
| Subscriptions | **Write** | immediate cancellation on account deletion (approved policy); read coverage and status for verified facts | deletion billing step; lifecycle verification | Read is enough until the deletion-cancellation step |
| Invoices | Read | coverage periods, renewal outcome and amounts for verified facts | renewal and grace verification | no |
| Payment Intents | Read | verify a pass payment's amount, currency and status before granting | settlement verification | no |
| Charges | Read | refund caps against the captured amount; dispute linkage | refund and reconciliation checks | no |
| Refunds | **Write** | execute **staff-approved** refunds only (finance or owner approval recorded first) | refund step | **yes: None until the refund step** of E2 |
| Events | Read | authoritative re-fetch of a webhook event before acting; replay and reconciliation | webhook processing | no |
| Disputes | Read | record DISPUTED and place a legal hold (runbook §3) | dispute handling | yes: until the dispute test |
| Test clocks | **Write** | advance time for renewal, 72-hour grace, failed-renewal and cancellation tests | sandbox lifecycle tests only (test clocks do not exist in live mode) | yes: until the lifecycle tests |
| Webhook Endpoints | None | signature verification uses the signing secret, not an API permission | | |
| Everything else (Payouts, Balance, Payment Links, Coupons, Promotion codes, Tax, Connect, Issuing, Treasury, Files, Reporting, …) | None | not used; no coupons, tax collection, Connect or payouts in scope | | |

**Not needed by any key:** Setup Intents and Payment Methods (Checkout and the Portal collect cards), Payment Links, Coupons, Promotion codes, Tax, Accounts and Connect, Payouts.

### Staged enablement inside E2 (smallest key at each step)
1. **Catalogue.** Key A (Products, Prices Write). Key B: Products and Prices Read only.
2. **Pass purchase.** Key B adds Customers Write, Checkout Sessions Write, Payment Intents, Charges, Events Read.
3. **Plus subscription.** Key B adds Invoices Read and Subscriptions Read. Test clocks Write is added for lifecycle tests.
4. **Deletion cancellation.** Subscriptions goes from Read to Write.
5. **Portal.** Key A configures it; Key B gets Customer portal Write.
6. **Refunds and disputes.** Refunds Write and Disputes Read.

## 2. Production readiness and blocker register

**Priority:**
- **P0:** blocks the gate.
- **P1:** must close before the gate's sign-off.
- **P2:** recommended before the gate.

### E2: sandbox payments
| # | P | Blocker | Owner | Notes |
|---|---|---|---|---|
| E2-1 | P0 | Owner approval to start E2 (separately from merging #29) | Owner | |
| E2-2 | P0 | Key A and Key B created manually with the matrix above; E1 key unchanged | Owner | no `sk_`; values never shared |
| E2-3 | P0 | PR #29 merged after green CI and review | Owner | |
| E2-4 | P1 | Staff refund approval surface with server-side roles (support submits; finance or owner approves; moderation none) | Dev | admin branch integration, or a minimal staff route behind auth |
| E2-5 | P1 | Webhook endpoint reachable for sandbox (Stripe CLI forwarding locally; staging endpoint later) | Dev/Owner | signing secret goes to the vault only |
| E2-6 | P1 | Stripe adapters replace the simulated ones (deletion cancellation, refund execution), with verified-fact completion | Dev | E2 scope |
| E2-7 | P2 | Dedicated test database per E2 run; never `mawica_test` | Dev | standing rule |

### E3: customer-facing (sandbox purchasing visible to customers)
| # | P | Blocker | Owner |
|---|---|---|---|
| E3-1 | P0 | Content-Security-Policy (Stripe Checkout redirect, js.stripe.com if used) and HSTS ≥ 1 year with preload decision | Dev |
| E3-2 | P0 | Terms, refund policy and privacy notice: legal review (ACL statutory rights, informed forfeiture wording) | Owner + legal |
| E3-3 | P0 | Staff console merged with server-side authorisation for refunds, holds, resolutions and contact reads | Dev |
| E3-4 | P1 | Scheduled jobs deployed (lifecycle sweep, deletion resume, nightly reconciliation, weekly retention dry run) | Ops (Azure approval) |
| E3-5 | P1 | Online deletion and online refund requests: separate owner gate decisions (`ACCOUNT_GATES`) | Owner |
| E3-6 | P1 | Physical-device AR and 3D validation on iOS and Android | Owner/QA |
| E3-7 | P2 | Customer notices channel decision (email or push stay off until chosen; consent) | Owner |

### E4: live payments
| # | P | Blocker | Owner |
|---|---|---|---|
| E4-1 | P0 | Stripe live account verification (business details, bank account, statement descriptor, AUD settlement) | Owner |
| E4-2 | P0 | Live restricted keys re-created from the same matrix (no Test clocks); `livePayments` gate change by reviewed code | Owner/Dev |
| E4-3 | P0 | Accountant review: retention periods (P3-7), GST position (no tax collection decision), revenue recognition for passes | Owner + accountant |
| E4-4 | P0 | Production deletion registry (Azure WORM append blob, separate account, private endpoint, managed identities) plus a **restore drill** with `MAWICA_RESTORE_LOCK` | Ops |
| E4-5 | P0 | Backup policy (30-day target) and restore rehearsal per runbook §13 | Ops |
| E4-6 | P1 | Live webhook endpoint, monitoring and alerting on reconciliation rows | Ops |
| E4-7 | P1 | Emergency shutdown rehearsed (runbook §14) | Owner/Ops |

### General production (independent of Stripe gates)
| # | P | Item | Owner |
|---|---|---|---|
| G-1 | P1 | Dependency refresh (Prisma CLI → `effect`, `cross-spawn` advisories; dev-time only today) in a separate controlled PR | Dev |
| G-2 | P1 | Operational procedures adopted: runbook review, role assignment, monthly legal-hold and unconfirmed-cancellation reviews | Owner |
| G-3 | P1 | Admin branches reviewed against Phase 3 (migration order already verified both ways) before merging | Dev |
| G-4 | P2 | Pre-existing MeetLumi dev-only validation error (separate branch) | Dev |
| G-5 | P2 | Commit authorship: Phase 3 commits use the `@tricab.com` email (consistent with `main`); decide whether future Mawica commits should use a personal address | Owner |

## 3. E2A (approved scope, 2 December 2026): baseline, key creation and catalogue provisioning

### Verified baseline
- **Merge:** PR #29 merged as `d9b8d84`. CI #54 (PR) and #55 (main) both passed.
- **Branch:** `main` fast-forwarded to `d9b8d84`; all seven Phase 3 commits are present. Working branch `feature/stripe-e2-sandbox-integration` was created from it.
- **Repository and identity:** ThilanL/mawica, GitHub identity ThilanL.
- **Preserved:** both stashes and all untracked files are untouched.
- **Sandbox connection:** the configured key is a restricted test key; the webhook signing secret is set (values not displayed).
  - The read-only E1 check reached the sandbox. It contains **0 products and 0 prices**, so there is nothing to duplicate.
  - Probe of the E1 key's scope: Events read is allowed; Customers and Checkout Sessions reads are refused (403), as expected for least privilege.

### Key creation (owner, Stripe Dashboard)
1. In the **Mawica sandbox** (test mode), go to Developers → API keys → **Create restricted key**. Choose "for your own use / building your own integration" if Stripe asks.
2. Set every category to **None** first, then raise only the rows below. Leave the existing E1 key unchanged.

**Key A, "Mawica E2 Catalogue Setup":**
- Products: Write
- Prices: Write
- everything else: None

Keep it outside the app: never in `.env.local` or Key Vault. It is used only in your own terminal as `STRIPE_PROVISIONING_KEY` for the provisioning run. Revoke or disable it afterwards.

**Key B, "Mawica E2 Runtime":**
- Read: Products, Prices, Invoices, Payment Intents, Charges, Events, Subscriptions
- Write: Customers, Checkout Sessions
- everything else: None

Store it later as `STRIPE_SECRET_KEY` in your own environment. It replaces the E1 key in `.env.local` only when E2B starts (you keep the E1 key's value).

### Additional permissions checked
- **Key A** needs nothing more. Product retrieve and price listing by lookup key are reads, and Write includes Read.
- **Key B** for the E2B Checkout flow:
  - Checkout Sessions: Write creates payment-mode and subscription-mode sessions. Stripe creates the subscription itself, so the key does not need Subscriptions: Write.
  - Expanding `subscription`, `invoice` or `payment_intent` on a retrieved session needs the matching Read, which is already granted.
  - Customers: Write covers creating the classic Customer.
- **Webhook signature checks** need no API permission.
- **Not needed now:** Customer portal, Refunds, Disputes, Test clocks, Subscriptions Write and Webhook Endpoints. Each is requested separately at its own E2 step.
- **Docs caveat:** Stripe's documentation does not publish a per-endpoint permission table. Any missing permission shows as a 403 in the key's request log and fails safe, so E2B will verify these against the sandbox before any purchasing path is exercised.

### Catalogue provisioning plan
**Script:** `scripts/stripe-e2a-provision.mts` (uncommitted). Its default mode is a read-only **plan**. Creation needs `--apply --confirm E2A-CATALOGUE` plus `STRIPE_PROVISIONING_KEY` from the process environment, never from `.env` files.

| Product (custom ID) | Price lookup key | Amount |
|---|---|---|
| `mawica_premium_pass` "Mawica Premium Pass" | `mawica_premium_card_aud_v1` | AUD 2.99, one-time |
| `mawica_plus` "Mawica Plus" | `mawica_plus_month_aud_v1` | AUD 10, every month |
| `mawica_plus` "Mawica Plus" | `mawica_plus_year_aud_v1` | AUD 60, every year |

**Duplicate protection:**
- fixed product IDs (Stripe returns `resource_already_exists`)
- unique lookup keys, never transferred
- deterministic idempotency keys
- anything existing that differs from the catalogue stops the run
- no update, archive or delete path exists
- live-mode objects are refused

**Plan run with the E1 key:** 2 products and 3 prices would be created, 0 problems. Apply without `--confirm`, and apply without a provisioning key, are both refused.

**After provisioning:**
1. Run `scripts/stripe-catalogue-check.mts` with the E1 key. Expect MATCH for the three E2A lookup keys and MISSING for the five deferred ones.
2. Re-run the plan. Expect all MATCH.

Corporate, Unlimited and Event stay deferred.

## 4. Sandbox identity mismatch (investigated 2 December 2026; nothing changed)

### Findings
| Item | Result | Evidence |
|---|---|---|
| Stripe CLI login | **Mawica sandbox, `acct_1UenarLaifZsdpf9`** | CLI profile; banner "Running in Mawica sandbox · sandbox" |
| Original E1 sandbox | **`acct_…dpf9`**: name "Mawica sandbox", AU, AUD, standard, created 23 Nov 2026, business URL www.mawica.com | supported read-only `GET /v1/account` through the CLI login; matches the Phase 1B and Phase 2 records |
| E1 key (`.env.local`) | dpf9 | the 27 Nov `GET /v1/account` record, plus today's key-prefix check |
| Key A and Key B | another account, ending **JjET** | key-prefix check only. Key A and Key B cannot read the account (no Account permission), and the CLI is not signed in to it, so this needs Dashboard confirmation |
| dpf9 catalogue and webhook endpoints | 0 products, 0 prices, 0 Dashboard webhook endpoints | read-only lists |
| `STRIPE_WEBHOOK_SECRET` | taken from `stripe listen` for dpf9 on 27 Nov (Phase 2 §7). It **no longer matches** the CLI's current listen secret (hash comparison only); the CLI profile was rewritten on 2 Dec, and a re-login rotates the listen secret | file dates, hash fingerprints |

### Recommendation: keep dpf9 as the only Mawica sandbox
- All approvals, the E1 evidence, the CLI login and the account settings (AU, AUD, www.mawica.com, statement descriptor) refer to dpf9. Nothing has been provisioned anywhere yet, so staying costs nothing.
- Create a new Key A and Key B in dpf9 with the same permissions. Leave the JjET keys untouched until you decide; later, expire them.
- Refresh `STRIPE_WEBHOOK_SECRET` from `stripe listen --print-secret` on dpf9 (written without display, as in Phase 2 §7). This is needed whichever sandbox is kept.

### If JjET should become authoritative instead (not recommended without a reason)
1. Confirm in the Dashboard that JjET is a Mawica sandbox (Settings → Business → Account details: ID, name, country AU, currency AUD, business URL) and not another business's sandbox.
2. Make a one-off E1 replacement key in JjET (Products, Prices, Events: Read) and swap it into `.env.local` (owner).
3. Run `stripe login` and choose the JjET sandbox. Refresh the webhook secret from `stripe listen` and re-run the preflight: all three keys must report the same account.
4. Copy the business settings (name, URL, statement descriptor, AUD). Update the records (1B, Phase 2, memory) from dpf9 to JjET.
5. Leave dpf9 dormant, with its keys expired only after your approval.

### Preflight changes after the decision
- Compare every key with the account the CLI reports through supported `GET /v1/account`, instead of comparing only with E1.
- Stop if the CLI account differs from the expected account ID.
- After provisioning, confirm that E1 and Key B can both see the products Key A created (this proves they share an account).

## 5. Decision: authoritative sandbox (owner-approved 2 December 2026)
**Mawica sandbox, `acct_1UenarLaifZsdpf9`** (Australia, AUD, www.mawica.com) is the only Stripe environment for Mawica payment integration until E4.
- The JjET account is **not** used. Its two keys stay untouched (not revoked) until a separate decision.
- The E1 restricted key is preserved unchanged.

### Done (text-only evidence)
**Stripe CLI:** a supported `GET /v1/account` returns `acct_1UenarLaifZsdpf9`, AU/aud, www.mawica.com.

**Webhook signing secret:**
- `STRIPE_WEBHOOK_SECRET` was refreshed from `stripe listen --print-secret` on the dpf9 CLI login and written into `.env.local` without being displayed.
- It was written only after the CLI account was confirmed as dpf9.
- `.env.local` is owner-only (`-rw-------`) and ignored by git.

**Active-listener check:**
- A temporary `stripe listen --events checkout.session.completed --forward-to localhost:3000/api/stripe/webhook` reported ready.
- Its signing secret matches `.env.local` (SHA-256 fingerprints identical).
- The listener was stopped afterwards; no event was triggered.

**Account guards (shared module `scripts/stripe-sandbox.mts`, uncommitted):**
- **Expected account:** `acct_1UenarLaifZsdpf9` with the AU/AUD/www.mawica.com profile.
- **Key preflight:** refuses unless:
  - the CLI account (supported API) is authoritative
  - every key's account is authoritative (supported `GET /v1/account` where permitted, otherwise the key's embedded account)
  - the CLI, E1 and Key B see the **same newest Event**, a shared-object proof of one account
  - Key A and Key B permissions match the approved matrix
- **Provisioning:** refuses unless the CLI and the key are both authoritative. After an apply, the read-only E1 key must see the created products, which proves the account for Key A.
- **Self-tests:**
  - plan run: account guard passed (CLI authoritative, key …dpf9)
  - a fabricated foreign key was refused with "account mismatch" before any write
  - the shared-Event check confirmed the same account for the CLI and the E1 key
- **Checks:** ESLint and TypeScript pass.

## 6. Key B: Refunds Read through the combined "Charges and Refunds" permission (owner-approved 2 December 2026)

### What happened
The replacement keys passed every identity check:
- the CLI, E1, Key A and Key B are all on dpf9
- the shared-Event check passed

The only gap: Key B's read-only Refunds list was **allowed** while the matrix said denied.

### Stripe behaviour
- The current Dashboard offers no separate Refunds row; refunds are part of one **"Charges and Refunds"** permission (owner observation in the Dashboard). Key B's `GET /v1/refunds` succeeding while that row is set to Read is consistent with this.
- Stripe's public key documentation (`stripe docs /keys`, `/keys/restricted-api-keys`) does not describe the combination either way, so the evidence is the Dashboard plus the read result.
- Charges: Read therefore unavoidably includes Refunds: Read.

### Approved matrix change
- **Key B:** Refunds goes from None to **Read**, through Charges and Refunds: Read.
- **Refunds Write stays unapproved for every key.** In the Dashboard, Key B's "Charges and Refunds" row must show **Read**, never Write.
  - This cannot be verified through the API without attempting a refund, which is not allowed. It is a Dashboard confirmation, and the preflight now prints it as a required step.
- **Application:** no Stripe refund call exists in the code (enforced by a test). Refunds stay staff-approved and simulated (Phase 3F), and all purchasing gates stay off.
- **Everything else is unchanged.**
  - Key A: Products and Prices only.
  - Disputes and Webhook Endpoints: denied for every key.
  - E1: Products, Prices and Events only.
  - Write only where approved: Key A Products and Prices; Key B Customers and Checkout Sessions.

### Code and tests (uncommitted)
- **Shared matrix:** `scripts/stripe-sandbox.mts` now holds the approved read matrix (`APPROVED_READ_ACCESS`) and the write list (`APPROVED_WRITE`), so the preflight uses one source of truth.
- **New tests, `tests/stripe-e2-preflight.test.ts` (10 tests):**
  - authoritative account constant
  - supported account read and fallback, with mismatch refusal
  - only the last 4 characters of an account are shown
  - organization, full-access, live and publishable keys are refused
  - Refunds is readable only by Key B and writable by no key
  - every other restriction is unchanged
  - the preflight only lists
  - provisioning can only create products and prices
  - no application money movement; gates off
- **Results:**
  - full suite: **854/854** on the isolated DB `mawica_test_p3g4_20261202`
  - TypeScript (project and scripts) clean
  - ESLint clean
  - Stripe secret scan: 0 source files, 0 client bundle files
