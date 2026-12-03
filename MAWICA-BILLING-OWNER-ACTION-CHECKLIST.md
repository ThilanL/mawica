# Mawica Billing: Owner Action Checklist (consolidated sandbox window)

**Status:** decisions D-1–D-4 approved and tooling P-0–P-6 implemented (3 December 2026). The owner steps below have not been run. No credential, Dashboard setting, Azure resource or database was changed while preparing it.
**Baseline:** branch `feature/stripe-e2-sandbox-integration` at `a22fc4a` (E3), 11 commits ahead of `main`, not pushed. All purchasing gates are `false`.
**Scope:** Free, Premium Pass, Plus monthly (AUD 10) and Plus annual (AUD 60). Corporate, Unlimited, Event and promo codes stay off. No Stripe product or price is created.
**Sandbox:** the authoritative sandbox is `acct_…dpf9` (AU, AUD). Every Dashboard step below must be done with that sandbox selected. Check the account switcher (top left) before each block.

Dashboard labels below follow Stripe's current Dashboard as far as it is known. Stripe moves pages between **Developers** and **Workbench** from time to time. If a label differs, use the Dashboard search for the page name given in bold.

---

## 0. Shortest practical sequence

You can do every Stripe Dashboard step in one sitting (blocks A to E, about 30 minutes). The local steps (F to H) follow in one terminal session. Staging (block S) is a separate, later sitting, after the local window passes.

| Order | Block | Where | Needs a decision first? | Time |
|---|---|---|---|---|
| 1 | **A. Retire Key A, keep E1 rollback** | Dashboard + terminal | no | 5 min |
| 2 | **B. Create the runtime key (Key C)** with the matrix in §B.2 | Dashboard | **D-1** (new key vs expand Key B) | 10 min |
| 3 | **C. Customer portal configuration** | Dashboard | **D-2** (cancellation on or off) | 5 min |
| 4 | **D. Payment methods and Adaptive Pricing check** | Dashboard | no | 3 min |
| 5 | **E. Test clocks (optional)** | Dashboard | **D-3** (approve test clocks and the sandbox-only code change P-3) | 2 min |
| 6 | **F. Local secrets: RATE_LIMIT_SALT rotation, WELCOME_PEPPER check** | terminal | no | 5 min |
| 7 | **G. Key C into `.env.local`, portal id, preflight** | terminal | no | 10 min |
| 8 | **H. Isolated database and test users** | terminal | approval to migrate the sandbox database | 10 min |
| later | **S. Staging credentials, webhook endpoint, Key Vault** | Dashboard + Azure | staging plan approval | 30 min |

Webhook endpoints: none are needed for the local window, because the Stripe CLI forwards events with its own signing secret. The staging endpoint is created in block S.

---

## Decisions (all approved by the owner, 3 December 2026)

| # | Decision | Recommendation |
|---|---|---|
| D-1 | Expand Key B, or create a dedicated least-privilege runtime key. | **Create a new key, "Key C (mawica-sandbox-runtime-local)".** Key B stays untouched as the E2B rollback until the window passes, then expires. Staging later gets its **own** key, Key S, with the same matrix, so either can be rotated without touching the other. |
| D-2 | Customer portal: may customers cancel there? | **Cancellation OFF.** Customers move to Free in Mawica, which always settles through the verified path. Plan switching OFF. (If you prefer cancellation ON, choose "at end of billing period" only, with no proration and no refund. Mawica handles the resulting `cancel_at_period_end` like the in-app move to Free.) |
| D-3 | Test clocks for renewal, failed renewal, grace and suspension scenarios. | **Approve.** Without them those scenarios cannot be run in one window. This needs prepared code change **P-3** (sandbox-only customer creation on a test clock) and **P-4** (an operator `--now` for the lifecycle clock on the sandbox database). Both are listed in the test plan §2. They are not implemented yet. |
| D-4 | The preflight's approved permission matrix in code (`scripts/stripe-sandbox.mts`) still has Key B's E2B matrix: Disputes denied, Refunds never writable, no Key C. | **Approve prepared change P-1:** add Key C (and later Key S) with the §B.2 matrix. It is a test-tooling change only. Without it the preflight would report a STOP for a correctly configured Key C. |

---

## A. Retire Key A and preserve the E1 rollback (M1)

**A.1 Dashboard.** Go to **Developers → API keys**, then **Restricted keys**.
1. Find **Key A** (the provisioning key used for E2A).
2. If it shows an expiry date in the past, or does not exist, note "Key A: expired" and the date shown.
3. Otherwise open its menu and choose **Expire key** with **Now**.
4. Do not touch the E1 key or Key B.

**A.2 Terminal (repository root, zsh).** Confirm the E1 rollback file still exists and is protected. This prints names and modes only:

```bash
ls -l .env.local.e1-rollback 2>/dev/null && stat -f "%Sp" .env.local.e1-rollback || echo "E1 rollback file missing - create it in G.1 before any key change"
```

```bash
git check-ignore -v .env.local.e1-rollback
```

Pass: mode `-rw-------`, and `.gitignore` reports the `.env*` rule.

**A.3 Confirm Key A is no longer in any env file.** This prints matching variable **names** only:

```bash
grep -l "^STRIPE_PROVISIONING_KEY=" .env.local .env.local.* 2>/dev/null | sed 's/$/: STRIPE_PROVISIONING_KEY present/' || true
```

If any file is listed, delete just that line in your editor. The key is dead after A.1, but keep files clean.

---

## B. Runtime key, Key C (M3, M6)

### B.1 Create it

1. Go to **Developers → API keys → Create restricted key**.
2. Choose "Building your own integration" if asked.
3. Name it `mawica-sandbox-runtime-local (Key C)`.
4. Set **every** permission exactly as in §B.2. Anything not listed stays **None**.
5. Create the key.
6. **Do not copy it into chat, a note or a file.** Leave the reveal dialog open until G.2, or reveal it again later.
7. **IP restriction:** optional. If you add one, use your current public IP.

### B.2 Permission matrix (least privilege, derived from every Stripe call in the code)

| Dashboard resource | Access | Why (code path) |
|---|---|---|
| **Customers** | **Write** | `customers.create`: one Stripe customer per wallet, opaque metadata only (`stripe-gateway.ts`, E2B D-2) |
| **Checkout Sessions** | **Write** | create and expire Premium Pass and Plus Checkout; retrieve with expansions |
| **Subscriptions** | **Write** | plan change, cancel at period end, revoke, immediate cancel on deletion or refund-ended coverage (E2D/E2E) |
| **Subscription schedules** *(may be listed under Subscriptions; if it has its own row, set it here)* | **Write** | annual → monthly at renewal: create, update, release (E2D) |
| **Customer portal** | **Write** | `billing_portal.sessions.create` with the approved configuration (E2D) |
| **Refunds** | **Write** on Key C; **Read** on Key S | `refunds.create` for staff-approved refunds only, with idempotency key `mawica-refund-<id>` (E2E). It runs only from the local tool `scripts/sandbox-refund.mts`; staging only reads refunds (webhooks, reconcile). |
| **Products** | Read | catalogue verification (preflight) |
| **Prices** | Read | price lookup by `lookup_key` (the price is never sent from the browser) |
| **Invoices** | Read | renewal, proration settlement, payments expansion (E2C/E2D/E2E) |
| **Payment Intents** | Read | Premium Pass fulfilment check (amount, currency, customer) |
| **Charges** | Read | fulfilment check; refunds on a charge; financial report. The Dashboard combines **Charges and Refunds** into one permission: Key C sets it to Write, Key S to **Read**. |
| **Disputes** | Read | dispute verification (`charge.dispute.*`) and the financial report |
| **Events** | Read | preflight shared-Event check; optional event re-fetch |
| **Test clocks** | Write **only if D-3 is approved** (local key only) | create, advance and delete clocks for the renewal scenarios |
| Webhook endpoints, Payment methods, Balance, Payouts, Transfers, Connect, Account, Files, Credit notes, Promotion codes, Coupons, Tax, everything else | **None** | not used |

Deliberately absent: **Products/Prices Write** (the catalogue is provisioned; no new products), **Invoices Write**, **Coupons/Promotion codes** (Q9: none), **Webhook endpoints** (configured by you in the Dashboard only).

The preflight probes read access only (LIST calls). Write scopes cannot be verified without writing, so B.2 is your confirmation that they are set. Step G.4 checks everything that can be checked read-only.

---

## C. Customer portal configuration (M4)

Go to **Settings → Billing → Customer portal**. This edits the sandbox's default portal configuration, which is a Stripe object. That is the approval asked for under M4.

| Section | Setting | Value |
|---|---|---|
| Payment methods | Allow customers to update payment methods | **On** |
| Invoice history | Show invoice history | **On** |
| Customer information | Allow updating email, address, phone, tax ID | **Off** (Mawica sends no personal data to Stripe; D-2) |
| Subscriptions → Cancel | Allow customers to cancel | **Off** (D-2 recommendation). If On: "At the end of the billing period", no proration, cancellation reason optional. |
| Subscriptions → Switch plan | Allow switching plans | **Off**: switching runs in Mawica only |
| Subscriptions → Pause | | **Off** |
| Business information | Privacy policy / Terms URLs | `https://staging.mawica.com/privacy` and `/terms` (the public site's pages; only links) |
| Default redirect link | | leave empty: Mawica sends `return_url = <site>/account/membership` per session |
| Portal link (no-code login link) | | **Off**: only Mawica opens portal sessions, for the signed-in owner |

Save. The configuration id (`bpc_…`) is needed in G.3. It is not a secret, but the Dashboard may not display it. G.3 reads it with the Stripe CLI (read-only).

---

## D. Payment methods and Adaptive Pricing check (read-only confirmation)

The code already enforces both for every Checkout Session:
- `allowed_payment_method_types: ["card"]` (D-4: cards only; Apple Pay and Google Pay are card wallets and remain possible);
- `adaptive_pricing: { enabled: false }` (AUD only).

The Dashboard is the second layer:
1. **Settings → Payments → Payment methods.** Confirm **Cards** is on. Other methods may stay as they are; Mawica's sessions never offer them. Do not enable BNPL or bank debits for this window.
2. **Settings → Payments → Adaptive Pricing** (or **Checkout and Payment Links → Adaptive Pricing**). Confirm it is **off**. If on, switch it off. This is a sandbox setting change, and is approved by this checklist only if you agree.
3. **Settings → Billing → Subscriptions and emails.** For the sandbox, **turn off customer emails** (receipts, upcoming renewal, failed payment). Test customers have no email in Stripe anyway (D-2), so this is belt and braces.
4. **Settings → Billing → Subscriptions → Manage failed payments (Smart Retries).** Note the current retry schedule and the final action, and write them in the test log. The final action must be **"cancel the subscription"** or **"leave past due"** as set today. Do not change it during the window. The failed-renewal scenario (T2 P-SUB-06) records what Stripe actually does.

**Recorded 3 December 2026 (owner confirmation, sandbox `…dpf9`; also in `docs/sandbox/consolidated-window-log.md` §0):**

| Item | Recorded value |
|---|---|
| Cards (D.1) | Enabled; other payment methods unchanged |
| Adaptive Pricing (D.2) | **Off** (switched off in the sandbox by the owner) |
| Customer subscription emails (D.3) | All five options off. Successful-payment and refund receipts (Settings → Business → Customer emails) not separately verified; sandbox does not send automatic receipts. |
| Smart Retries (D.4) | **On**, 8 retries within 2 weeks |
| Subscription after the first failed renewal | Left overdue (`past_due`) |
| Subscription when all retries fail | **Cancel the subscription** |
| Invoice when all retries fail | **Leave overdue** |

Owner decision: keep these unchanged for the staging and local windows. They match Mawica's policy:
- 72-hour grace, then suspension, on Mawica's own clock;
- recovery on `invoice.paid` while the period is current;
- `customer.subscription.deleted` → ENDED;
- a later payment of the overdue invoice opens `PAYMENT_AFTER_SUBSCRIPTION_END` for refund review.

---

## E. Test clocks (only if D-3 is approved)

Nothing is created here in advance. During the window, each renewal scenario creates its own clock in **Billing → Subscriptions → Test clocks** (or **Workbench → Test clocks**), named `mawica-<scenario id>`, frozen at the current time. The clock id (`clock_…`) is entered when the test user's wallet first creates its Stripe customer (P-3). Clocks are deleted at the end of the window; deleting a clock deletes its customers and subscriptions in the sandbox.

---

## F. Local secrets (M2)

**F.1 Rotate the local `RATE_LIMIT_SALT`.** The only effect is that local rate-limit buckets reset. The new value is generated in-process and never printed:

```bash
node -e 'const fs=require("fs"),c=require("crypto");const p=".env.local";const l=fs.readFileSync(p,"utf8").split("\n");if(l.filter(x=>x.startsWith("RATE_LIMIT_SALT=")).length!==1){console.error("Refused: expected exactly one RATE_LIMIT_SALT line");process.exit(2)}const v=c.randomBytes(32).toString("hex");fs.writeFileSync(p,l.map(x=>x.startsWith("RATE_LIMIT_SALT=")?`RATE_LIMIT_SALT="${v}"`:x).join("\n"));console.log("RATE_LIMIT_SALT rotated (value not shown)")'
```

Do this **before** G.1, so the E1 rollback file keeps the old salt and the window file has the new one. Either is harmless.

**F.2 `WELCOME_PEPPER`: no rotation.**
- **Decision recorded:** the exposed value is the local development pepper. It is kept, because rotating it would unlink the existing local welcome-gift tombstones (`WelcomeGrantTombstone`), and previously deleted local users could then claim the welcome card again.
- **Required instead:** staging and production must each have an independently generated pepper.
  - The staging pepper was generated by `infra/staging/deploy.sh` with `openssl` when the foundation was created.
  - Prove they differ without printing either value. Run this only if you are signed in to the staging subscription. It is a Key Vault **read**, needs the "Key Vault Secrets User" role, and both values stay in shell memory:

```bash
L=$(node -e 'const l=require("fs").readFileSync(".env.local","utf8").split("\n").find(x=>x.startsWith("WELCOME_PEPPER="));process.stdout.write(require("crypto").createHash("sha256").update((l||"").slice(15).trim().replace(/^"|"$/g,"")).digest("hex"))'); S=$(az keyvault secret show --vault-name kv-mawica-stg-urw2b --name welcome-pepper --query value -o tsv | tr -d '\n' | shasum -a 256 | cut -c1-64); [ -n "$S" ] && [ "$L" != "$S" ] && echo "staging pepper differs from local: OK" || echo "STOP: same value or not readable"; unset L S
```

  - Repeat with `RATE_LIMIT_SALT` in place of `WELCOME_PEPPER` (both in the node part and the secret name `rate-limit-salt`).
  - Production does not exist yet. Its provisioning must generate fresh values. This is recorded in the staging plan §9.
- If staging ever had the **same** pepper, stop. Rotating staging's pepper also needs the tombstone migration strategy, which is not yet designed.

---

## G. Key C into `.env.local`, portal id, preflight (M3)

Open a **fresh** terminal in the repository root.

**G.0 Pre-conditions.** Expected output: `not exported` three times.

```bash
for v in STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET DATABASE_URL; do [ -z "${(P)v+x}" ] && echo "$v not exported" || echo "$v EXPORTED - open a fresh terminal"; done
```

**G.1 Back up the current environment.** If `.env.local.e1-rollback` already exists from B5, keep it as it is. It is the E1 rollback. Make a second backup of today's file instead:

```bash
cp -p .env.local .env.local.pre-window && chmod 600 .env.local.pre-window && stat -f "%Sp %N" .env.local.pre-window
```

**G.2 Replace `STRIPE_SECRET_KEY` with Key C (hidden input).** This is the same refusing script as B5 §3.2: it requires `rk_test_`, refuses an identical value, and requires exactly one line.

```bash
read -rs "K?Key C (input hidden): "; echo; printf %s "$K" | node -e '
const fs=require("fs");let k="";process.stdin.on("data",d=>k+=d).on("end",()=>{k=k.trim();
if(!/^rk_test_[A-Za-z0-9]+$/.test(k)){console.error("Refused: not an rk_test_ restricted sandbox key");process.exit(2)}
const lines=fs.readFileSync(".env.local","utf8").split("\n");const at=lines.filter(l=>l.startsWith("STRIPE_SECRET_KEY="));
if(at.length!==1){console.error("Refused: expected exactly one STRIPE_SECRET_KEY line");process.exit(2)}
if(at[0].slice(18).trim().replace(/^"|"$/g,"")===k){console.error("Refused: identical to the current key");process.exit(2)}
fs.writeFileSync(".env.local",lines.map(l=>l.startsWith("STRIPE_SECRET_KEY=")?`STRIPE_SECRET_KEY="${k}"`:l).join("\n"));
console.log("STRIPE_SECRET_KEY replaced (value not shown)")})'; unset K
```

**G.3 Portal configuration id.** This is a read-only CLI call on the CLI's logged-in sandbox. It prints ids and flags only:

```bash
stripe get /v1/billing_portal/configurations -d limit=5 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);for(const c of r.data)console.log(c.id,"default="+c.is_default,"livemode="+c.livemode,"cancel="+c.features.subscription_cancel.enabled,"update="+c.features.subscription_update.enabled,"pm="+c.features.payment_method_update.enabled,"invoices="+c.features.invoice_history.enabled)})'
```

Pass: the default configuration shows `livemode=false cancel=<per D-2> update=false pm=true invoices=true`.

Add its id to `.env.local`. It is not a secret, but the command refuses anything that is not `bpc_…` and refuses a second line:

```bash
read "P?Portal configuration id (bpc_...): "; node -e 'const fs=require("fs");const v=process.argv[1];if(!/^bpc_[A-Za-z0-9]{8,64}$/.test(v)){console.error("Refused: not a bpc_ id");process.exit(2)}const p=".env.local";const l=fs.readFileSync(p,"utf8").split("\n").filter(x=>!x.startsWith("STRIPE_PORTAL_CONFIGURATION_ID="));fs.writeFileSync(p,l.join("\n").replace(/\n*$/,"\n")+`STRIPE_PORTAL_CONFIGURATION_ID="${v}"\n`);console.log("STRIPE_PORTAL_CONFIGURATION_ID set")' "$P"; unset P
```

**G.4 Confirm what changed** (counts and names only). Expected: the names differ only by `STRIPE_PORTAL_CONFIGURATION_ID`, plus `RATE_LIMIT_SALT` if F.1 ran before G.1.

```bash
echo "changed lines: $(diff .env.local.pre-window .env.local | grep -c '^[<>]')"; diff <(sed 's/=.*//' .env.local.pre-window) <(sed 's/=.*//' .env.local) && echo "names identical" || echo "(name differences above)"
```

**G.5 Preflight (read-only; P-1 is implemented).**

```bash
npx tsx --conditions=react-server scripts/stripe-key-preflight.mts --runtime
```

Pass:
- the key is `rk_test_`, on `…dpf9`;
- the read matrix equals Key C's approved matrix (Disputes allowed, Webhook endpoints denied);
- the shared-Event check reports "same event, same account";
- the webhook secret reports `match` while `stripe listen` runs;
- the summary does not start with `STOP`;
- exit 0.

**G.6 Rollback at any time:** `cp -p .env.local.pre-window .env.local` (Key B/E1 state), or `cp -p .env.local.e1-rollback .env.local` (E1 state). Then expire Key C in the Dashboard.

---

## H. Isolated database and test users

**H.1 Database.** Reuse the dedicated local sandbox database `mawica_e2b5_sandbox_20261202` (127.0.0.1:5433). It holds 0 users, 0 orders and 0 events, and no customer data. It needs the migrations added since B5 (E2C, E2D, E2E). All are additive.

```bash
source scripts/e2b-b5-env.sh && npx prisma migrate status
```

```bash
source scripts/e2b-b5-env.sh && npx prisma migrate deploy
```

The dev database, `mawica_test` and every test database stay untouched. Prepared change P-2 generalises the env and status scripts (name `mawica-sandbox`, plus subscription, change, refund and dispute sections). Until P-2 is approved, the SQL in the test plan §3 is used for verification.

**H.2 Test users.** All use `example.test` and are never real. Each signs in through the local outbox (`npx tsx scripts/e2b-b5-otp.mts --email <user>`).

| User | Used for |
|---|---|
| `mawica-sbx-pass@example.test` | Premium Pass scenarios |
| `mawica-sbx-other@example.test` | cross-account, concurrency, gate-close |
| `mawica-sbx-month@example.test` | Plus monthly lifecycle (test clock 1) |
| `mawica-sbx-year@example.test` | Plus annual lifecycle (test clock 2) |
| `mawica-sbx-fail@example.test` | failed renewal, grace, suspension (test clock 3) |
| `mawica-sbx-refund@example.test` | refunds and disputes |
| `mawica-sbx-closure@example.test` | account deletion with an active subscription; payment after closure |

**H.3 Secure environment configuration (local).**
- `.env.local` and its backups are mode 600 and git-ignored.
- No key is exported in any shell profile.
- `stripe listen` uses the CLI login (sandbox), never the runtime key.
- `.env.local` keeps `MAWICA_DEPLOY_ENV` unset and `EMAIL_PROVIDER` local-outbox only. The window's dev server runs with `NODE_ENV=development`, so the runtime guard allows purchasing only with gates flipped (test plan §1.4).

---

## S. Staging (separate sitting, after the local window passes and the staging plan is approved)

1. **Key S:** create `mawica-sandbox-runtime-staging (Key S)` with the §B.2 matrix, **without** Test clocks, and with the combined **Charges and Refunds** permission at **Read**, not Write (owner decision 3 December 2026).
   - **Test clocks read exception (owner-approved 3 December 2026):** the Dashboard shows Test clocks **None**, but the sandbox answers test-clock reads for Key S. The preflight tolerates that read only. Write is verified **denied**: 403 `billing_clock_write`, `req_dULe93X7LjzqTD`. Never set Test clocks to Read or Write on Key S. Evidence: `docs/sandbox/consolidated-window-log.md` §0.2.
2. **Webhook endpoint:**
   - Go to **Developers → Webhooks → Add endpoint**.
   - URL: `https://staging.mawica.com/api/stripe/webhook`. API version: `2026-11-18.endive`.
   - Events: exactly the 15 handled ones:
     - `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`
     - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
     - `invoice.paid`, `invoice.payment_failed`
     - `charge.refunded`, `refund.created`, `refund.updated`
     - `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`
3. **Key Vault:** store Key S, the endpoint signing secret and the portal id with hidden input. The commands are in the staging plan §6.
4. **Verify the signing secret:** send a **test event** from the endpoint page. The staging app must record it with signature verified. Then confirm a tampered request gets 400 (staging plan §6.4).
5. **Email:** staging uses `EMAIL_PROVIDER=none`, so test users cannot receive sign-in codes. Either enable Resend with `MAWICA_EMAIL_ALLOWLIST_REQUIRED=1` and an allowlist of your own test inboxes only, or approve the sign-in alternative in the staging plan §7.
