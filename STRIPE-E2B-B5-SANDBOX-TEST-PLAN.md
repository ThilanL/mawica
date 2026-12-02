# E2B-B5: Sandbox Test Plan (Premium Pass Checkout)

**Superseded for execution by `MAWICA-BILLING-MASTER-IMPLEMENTATION-PLAN.md` (2 December 2026): sandbox testing is consolidated after E2C–E3. The scenarios below are carried into the master plan unchanged.**

**Status:** prepared, NOT active. No gate has been opened. No Stripe customer, Checkout Session, payment or refund has been created. Credentials are unchanged. Nothing is committed, pushed, merged or deployed.

**Branch:** `feature/stripe-e2-sandbox-integration`. B1 18555fa, B2 e039b21, B3 1d75f6e, B4 0226be9; the B5 preparation below is uncommitted.

**Authoritative sandbox:** `acct_…dpf9` (AU, AUD).

The owner carries out every browser payment. Each step that changes a credential, a gate or Stripe state waits for the owner.

---

## 1. Pre-test safety review

| Check | Result | Evidence (text only) |
|---|---|---|
| All seven purchasing gates are off | **PASS** | `src/modules/billing/flags.ts`: `checkout`, `subscriptions`, `premiumPurchases`, `corporate`, `events`, `unlimited` and `livePayments` are all `false`. |
| Live payments are off | **PASS** | `livePayments: false`. The runtime guard also refuses when it is on. |
| The runtime guard refuses production and non-local use | **PASS** | `premiumCheckoutOpen()` = `checkout` AND `premiumPurchases` AND `purchaseRuntimeAllowed()`. The runtime half requires an `rk_test_` key, `livePayments` off, `NODE_ENV` ≠ `production`, and `MAWICA_DEPLOY_ENV` unset or `local`. `tests/e2b-b2.test.ts` covers 6 refusal cases. A production build serves both purchase pages as static 404s. |
| Prices match the E2A catalogue | **PASS** | Catalogue check with the E1 key: 3 MATCH, 0 drift; the other 5 entries are intentionally not provisioned. The strict resolver gives `premium_card` = price `…c3dP3v`, product `mawica_premium_pass`, 299 aud. |
| No unrelated code changes | **PASS** | The tree holds only the B5 preparation (§2, §3) plus pre-existing untracked folders (`admin/`, `docs/ci/`, the `docs/screenshots` zips, `storage/`, `tmp/`). Both stashes are kept. |
| Key A is expired | **OWNER-CONFIRMED, not API-verifiable** | The owner stated in the E2B planning message that Key A has expired. A restricted key's expiry cannot be read through the API. **Outstanding manual action:** in the Dashboard (sandbox `…dpf9` → Developers → API keys), confirm that Key A shows as expired or revoked. |

**Disclosure (must be reviewed by the owner):**
- During preparation, one local command that listed `.env.local` variable names also printed the values of `RATE_LIMIT_SALT` and `WELCOME_PEPPER` into this session's tool output. The name filter missed those two.
- The values were not written to any file, report or commit, and are not repeated here.
- Both are local-development values.
- Rotation is the owner's decision:
  - `RATE_LIMIT_SALT` can be rotated at any time; the only effect is that rate-limit buckets reset.
  - `WELCOME_PEPPER` is marked "never rotate": rotating it unlinks the existing welcome-gift tombstones. For this local database that only matters if those tombstones are needed.

**Verdict:** no safety check failed. The remaining item is the owner's Dashboard check of Key A, which is recommended before §4.

---

## 2. B4 concerns: review and corrections (uncommitted)

### 2.1 Cancellation page: verified status first (corrected)

**Before:** the page showed "No payment was taken" immediately, without checking anything.

**Now:**
- `PurchaseCancelled` shows "Checking this order…" and reads the owner-only order status API. That status only changes through verified webhook fulfilment.
- Its message comes only from `cancelledViewFor()`:

| Verified status | Message |
|---|---|
| PENDING | "No payment has been confirmed for this order. If you finished paying in another window, your pass will appear in your wallet shortly." The page never says "no payment was taken" here. |
| EXPIRED or FAILED | "No payment was taken" |
| PAID, PARTIALLY_REFUNDED, REFUNDED or DISPUTED | "This purchase is already paid", with no retry offered |
| Not found, an error, or an unknown status | "We couldn’t check this order right now. Please look at your wallet before trying again." |

### 2.2 Card reservation guidance (corrected; entitlement policy unchanged)

**When the wizard shows the guidance:**
- It restores the saved draft, with its publish key.
- It confirms through the order status API that the purchase is **PAID and the pass was granted**.
- Only then does it show the guidance.

**Personalise step:**
- "You bought a premium pass for this card… Publish it without changes to use the pass."
- "If you change it, the pass stays set aside for the original version until 7 days after purchase, then works for any premium card."

**Preview, after a change:**
- It explains that the pass can’t be used for this version.
- It offers **"Go back to the version you paid for"**, which restores the paid snapshot and its key.

**The policy itself is unchanged:**
- The earmark is matched by the publish key.
- An unchanged card reuses the key; a changed card gets a fresh key, as before.
- No engine, wallet or pass code was touched.

**Success page, card purchase:**
- "It's set aside for the card you were making, as it was when you bought it, for 7 days."
- "Publish that card without changes to use it. After 7 days it works for any premium card."

### 2.3 NEW blocker found and corrected: bought passes were invisible and unusable in the UI

The engine already spends passes correctly. In its spend order, a general pass needs no card credit. The UI did not know about passes:

- `walletSummary` exposed only the allowance (`premium.remaining`). After a purchase the wallet still said "No premium credits right now".
- The wizard disabled Publish ("No premium credit available") whenever the allowance was empty. A bought pass could therefore never be used from the UI, and the card-purchase offer, which is only reachable after a 402, could never appear.

**Fix (additive, display only; the engine still decides spending):**
- **`walletSummary.premium`** gains two fields:
  - `passes`: spendable bought passes;
  - `passesForAnyCard`: passes not earmarked for another card. It uses the same SQL conditions as the engine's general-pass pick.
- **Wallet:** a new `PassesLine` shows "N premium pass(es) you bought…", including how many are set aside for a card and for how long.
- **Wizard: `premiumPublishSource()`** mirrors the engine order:
  1. this card's pass, when the card is unchanged since purchase;
  2. otherwise 1 card + 1 premium credit;
  3. otherwise 1 pass for any card (no card credit needed);
  4. otherwise none.

  The wording and the button follow the chosen source ("Publish with 1 premium pass").
- **With nothing left and purchasing open:** the publish step shows **"Buy a premium pass (AUD 2.99)"** for this card.
  - The publish key is chosen when the person clicks.
  - It is saved in the draft before the tab leaves for Stripe.
  - Outside the window it stays the disabled "No premium credit available" button.
- **`BuyPremiumPass`** now also accepts `body` as a function, resolved before `beforeLeave`.

**Scheduling (completed afterwards, same change):**
- `SchedulePanel` uses the same `premiumPublishSource()` (now in `components/billing/premium-source.ts`), so a pass counts for scheduling too.
- For a card bought for, and still unchanged, it sends the purchase key as the Idempotency-Key, so the engine uses that earmarked pass.
- `POST /api/schedules` also returns `passesRemaining`.

### 2.4 Missed-webhook sweep: present and tested (not a blocker)

- `checkout/sweep.ts` (B3) provides:
  - `reconcilePendingCheckoutOrders`, for PENDING Checkout orders older than 5 minutes. It retrieves the session and applies it through the same `applyCheckoutSession` and per-session lock as the webhook.
  - `expireOpenCheckoutSessions`, for rollback.
  - Abandoned orders that never received a session are closed as `NO_SESSION` once their lifetime plus 5 minutes has passed.
- It runs manually: `npm run billing:sweep` and `npm run billing:sweep -- expire-open`. It prints counts only.
- Tests are in `tests/e2b-b3.test.ts` (42 in all, including sweep, concurrency with the webhook, and NO_SESSION).

### 2.5 Stripe API compatibility (SDK 23.2.0, API `2026-11-18.endive`)

- **Card only:** this API version has no `payment_method_types` on Checkout Sessions. Card-only is enforced with `allowed_payment_method_types: ["card"]`.
  - Confirmed in the SDK's `Sessions.d.ts`.
  - This is a **filter on the dynamically eligible methods**. **Card must stay enabled** in the sandbox Dashboard (Settings → Payment methods), or the session cannot be created.
  - Link and wallets are excluded by the filter.
- **Adaptive Pricing:** `adaptive_pricing: { enabled: false }`, so the charge is always 299 AUD. The fulfilment check refuses any other amount or currency (`AMOUNT_MISMATCH`).
- **`expires_at`** = now + 31 minutes, inside Stripe's allowed 30 minutes to 24 hours.
- **Customer email:** under D-2 the Customer is created with no email, so the hosted Checkout page may ask for one. **Use a test address** such as the test user's `@example.test` address. Never enter a real address.
- **Residual risk:** the parameter combination is first proven against the real API at the first session creation (P2/S2). If Stripe rejects it, the route returns 502/503, no order becomes payable, and nothing is granted. That would STOP the window (see §7).
- **`checkout.session.async_payment_succeeded` / `_failed`:** these do not occur for card payments. Their handling is covered by tests; the listener forwards them anyway.

### 2.6 Validation of the corrections

- Full suite 3× on a fresh test database (`mawica_test_e2b5_20261202`): **982/982** each run. The B4 baseline was 976; 6 tests were added.
- `tsc` clean.
- ESLint on `src`, `tests` and `scripts`: 0 errors, plus 2 warnings that were already present in `tests/email-resend.test.ts`. (Whole-tree ESLint errors are all in the untracked, pre-existing `admin/` folder.)
- `prisma validate`: valid.
- `next build`: compiled.
- Secret scan of the diff and the new files: 0 findings.
- `git diff --check`: clean.
- **One preparation fix:** the key preflight's `--runtime` webhook-secret hash now uses `crypto.hash()`. The read-only guard test forbids any `.update(` call pattern in that script, and the earlier `createHash().update()` had tripped it.

---

## 3. Key B transition (the owner runs these; zsh, in the repository root)

These commands never print a secret. Key B is typed into a hidden prompt, passed on **stdin** (never in arguments or the environment of a child process), and written only to `.env.local`. `.env.local` is mode 600 and git-ignored by the `.env*` rule.

**3.0 Pre-conditions.** These must print `not exported`, `.gitignore:34:.env*  .env.local.e1-rollback`, and `-rw-------`:

```bash
for v in STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET DATABASE_URL; do [ -z "${(P)v+x}" ] && echo "$v not exported" || echo "$v EXPORTED - open a fresh terminal"; done
```

```bash
git check-ignore -v .env.local.e1-rollback
```

```bash
stat -f "%Sp" .env.local
```

**3.1 Back up the current (E1) environment for rollback:**

```bash
cp -p .env.local .env.local.e1-rollback && chmod 600 .env.local.e1-rollback && stat -f "%Sp %N" .env.local.e1-rollback
```

**3.2 Replace only `STRIPE_SECRET_KEY` (hidden input).** The command refuses:
- a value that is not `rk_test_`;
- the E1 value already present;
- a file without exactly one `STRIPE_SECRET_KEY` line.

```bash
read -rs "K?Key B (input hidden): "; echo; printf %s "$K" | node -e '
const fs=require("fs");let k="";process.stdin.on("data",d=>k+=d).on("end",()=>{k=k.trim();
if(!/^rk_test_[A-Za-z0-9]+$/.test(k)){console.error("Refused: not an rk_test_ restricted sandbox key");process.exit(2)}
const lines=fs.readFileSync(".env.local","utf8").split("\n");const at=lines.filter(l=>l.startsWith("STRIPE_SECRET_KEY="));
if(at.length!==1){console.error("Refused: expected exactly one STRIPE_SECRET_KEY line");process.exit(2)}
if(at[0].slice(18).trim().replace(/^"|"$/g,"")===k){console.error("Refused: identical to the current key");process.exit(2)}
fs.writeFileSync(".env.local",lines.map(l=>l.startsWith("STRIPE_SECRET_KEY=")?`STRIPE_SECRET_KEY="${k}"`:l).join("\n"));
console.log("STRIPE_SECRET_KEY replaced (value not shown)")})'; unset K
```

**3.3 Confirm that exactly one line changed.** This prints counts only; expect `changed lines: 2` (one removed, one added) and `names identical`:

```bash
echo "changed lines: $(diff .env.local.e1-rollback .env.local | grep -c '^[<>]')"; diff <(sed 's/=.*//' .env.local.e1-rollback) <(sed 's/=.*//' .env.local) >/dev/null && echo "names identical" || echo "NAMES DIFFER - STOP"
```

**3.4 Verify that Key B is on the authoritative sandbox, its runtime permissions, and that the webhook secret matches the listener.** This is read-only: LIST calls plus `stripe listen --print-secret`, which only prints.

```bash
npx tsx --conditions=react-server scripts/stripe-key-preflight.mts --runtime
```

**PASS** requires all of:
- `Mode: --runtime`;
- the key is restricted and sandbox (`rk_test_`), on account `…dpf9`;
- the permission matrix equals Key B's approved matrix (Customers and Checkout Sessions allowed; the E1 key would fail here);
- the shared-Event check reports "same event, same account";
- the webhook signing secret reports `match`;
- the summary line does not begin with `STOP`;
- the command exits 0.

**If the webhook secret is a `MISMATCH`:** the `.env.local` `STRIPE_WEBHOOK_SECRET` does not belong to this CLI login. Do not proceed. Report it; replacing it is a separate owner action, using the same hidden-input pattern with `whsec_` as the required prefix.

**3.5 Catalogue still matches, with Key B.** Read-only. Expect 3 MATCH and 0 drift:

```bash
npx tsx --conditions=react-server scripts/stripe-catalogue-check.mts
```

**3.6 Rollback to the E1 credential** (at the end of the window, or on any STOP):

```bash
cp -p .env.local.e1-rollback .env.local && stat -f "%Sp" .env.local
```

Then:
1. Restart `npm run dev`. A running server keeps the old key.
2. Confirm the rollback:
   - the catalogue check (3.5) still shows 3 MATCH;
   - `--runtime` now **fails** on Customers and Checkout Sessions, as it should for the read-only E1 key.

After rollback the backup file still holds the E1 key; keep it or delete it (owner's choice). Nothing is revoked automatically.

---

## 4. Local sandbox environment

| Item | Value |
|---|---|
| Database | `mawica_e2b5_sandbox_20261202` on the isolated local cluster (127.0.0.1:5433). It is created and migrated, and currently holds 0 users, 0 orders, 0 Stripe events and the 6 standard plan entitlements. There is no production or customer data. The dev database and `mawica_test` are untouched. |
| Point a terminal at it | `source scripts/e2b-b5-env.sh` (prints only the database name; refuses a non-local or non-5433 URL) |
| Test users (example.test, never real) | `mawica-b5-buyer@example.test` (S1–S5, S7, S9), `mawica-b5-other@example.test` (S6, S8, S10, S11, S13), `mawica-b5-closure@example.test` (S12) |
| Starting entitlement (new Free user) | TOTAL 10/month, PREMIUM 1 (welcome gift), 0 passes, 0 orders |
| Premium card | **Lumi’s Wish** (`lumis-wish`). Any recipient, sender and message. Leave the default music. |
| Mail | Sign-in codes go to the local outbox. Read the newest one with `npx tsx scripts/e2b-b5-otp.mts --email <user>`. |

**Terminal 1: the app on the B5 database.** Started after §3 and the gate flip (§5):

```bash
source scripts/e2b-b5-env.sh && npm run dev
```

**Terminal 2: the Stripe CLI listener, only the 4 Checkout events:**

```bash
stripe listen --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired --forward-to localhost:3000/api/stripe/webhook
```

**Terminal 3: text-only verification** (source the env once per terminal):

```bash
source scripts/e2b-b5-env.sh
```

```bash
npx tsx --conditions=react-server scripts/e2b-b5-status.mts --email mawica-b5-buyer@example.test
```

The status report prints:
- the wallet, credits by unit, and passes (earmarked or general);
- each order with its full id, status and reason, purpose, timestamps, the **full** Checkout Session id, and the PaymentIntent id as a suffix only;
- payments;
- the per-session Stripe events with their outcomes;
- the ledger by kind (net);
- finance matters;
- the reconciliation problems for this wallet.

It is read-only and refuses any database other than the B5 one.

**Preparation steps (P0–P1, before any payment):**
- **P0.** Sign in as each test user at `http://localhost:3000` using the outbox code. Run the status script for each. Expected: `credits now: PREMIUM=1 TOTAL=10`, `premium passes: 0`, `orders: 0`, `reconciliation for this wallet: 0 problems`.
- **P1 (buyer only).** Create and publish Lumi’s Wish, which uses the welcome credit. Expected: `PREMIUM` gone (0), `TOTAL=9`, ledger `RESERVE`/`COMMIT` for 2 grants. The wallet page shows "No premium credits right now." and a **Buy a premium pass (AUD 2.99)** button.

---

## 5. Gate activation (prepared, NOT applied)

**Prepared change:** `STRIPE-E2B-B5-GATE-FLIP.patch` (untracked, at the repository root).
- It changes only `checkout: true` and `premiumPurchases: true` in `src/modules/billing/flags.ts`, each marked `E2B B5 TEMPORARY`.
- `livePayments` and every other gate stay `false`.
- `git apply --check` passes.

**Apply (only after the owner approves the window):**

```bash
git apply STRIPE-E2B-B5-GATE-FLIP.patch && git diff --stat src/modules/billing/flags.ts
```

If the owner wants it recorded, commit it separately as `chore(billing): TEMPORARY open E2B checkout gates for B5 sandbox window`. It is never pushed.

**Expected suite state while flipped:**

18 tests fail **by design**, because they assert "gates off". This was verified in a separate worktree, where the other 958 tests passed.

| Test file | Failing tests |
|---|---|
| billing-config | 2 |
| e2b-b1 | 1 |
| e2b-b2 | 3 |
| e2b-b3 (the D-3 test) | 1 |
| e2b-b4 | 3 |
| membership-allowances | 1 |
| phase3-reconciliation | 1 |
| premium-passes | 1 |
| refunds-account-deletion | 1 |
| scheduled-delivery-protection | 1 |
| stripe-e2-preflight | 1 |
| subscription-lifecycle | 1 |
| subscription-switching | 1 |

Do not "fix" these.

**Reversal (end of the window, or immediately on any STOP):**
1. Revert the flip:
   - if it is uncommitted: `git apply -R STRIPE-E2B-B5-GATE-FLIP.patch`;
   - if it was committed: `git revert <sha>`.
2. Run `git diff src/modules/billing/flags.ts`; it must show no gate set to `true`.
3. Restart or let the dev server reload. Then expect all of these:
   - `POST /api/billing/checkout/premium-pass` returns 404;
   - both purchase pages return 404;
   - no buy buttons are shown.
4. Optionally, close any still-open sessions with `npm run billing:sweep -- expire-open`. This is a Stripe write on the sandbox only.
5. Roll back the key (§3.6).
6. Rerun the full suite on a fresh test database. It must be fully green before any further commit.

---

## 6. Scenarios

**Common rules:**
- **Test cards:** any future expiry, any CVC, any name, postcode as asked.
- **Checkout email:** enter the test user's `@example.test` address.
- **Status command** below means `npx tsx --conditions=react-server scripts/e2b-b5-status.mts --email <user>` (Terminal 3).
- **Pass, every scenario:** no reconciliation problems for the wallet ("0 problems"), unless stated otherwise.
- **Rate limit:** 10 purchase starts per user per hour (D-6). A replay or a resume counts as a start. The user split above keeps each user at 7 or fewer. If a start returns "You've tried a few times…", wait; that is correct behaviour, not a failure.
- **Pending cap (D-6):** at most 3 unexpired pending orders per wallet.

**Run order:** P0 → P1 → S2 → S1 → S3 → S4 → S5 → S7 → S9 → S10 → S6 → S8 → S11 → S12 → S13 (last, because it closes the gates).

### S2: card-specific purchase (first live session creation, run first)

| | |
|---|---|
| Start | buyer after P1: PREMIUM 0, TOTAL 9, 0 passes, 0 orders |
| Browser | Create → Lumi’s Wish → personalise → Preview. The publish step shows "Buy a premium pass (AUD 2.99)" in place of the disabled button. Click it; the tab goes to `checkout.stripe.com` (only that host is accepted). Pay. The success page shows "Confirming your payment…", then "1 premium pass added" with the card-purpose text. Click **Finish your card**: the draft is restored and the personalise step shows "You bought a premium pass for this card…". Preview: "Publishing uses the premium pass you bought for this card." Publish. |
| Card | 4242 4242 4242 4242 |
| Stripe | 1 Customer (no email on the Customer), 1 Checkout Session `complete`/`paid`, 1 PaymentIntent `succeeded`, 299 AUD. Listener: `checkout.session.completed` → 200. |
| Order / payment | order `PAID`, purpose `card`, `paid` and `fulfilled` set, payments 1 (299 aud), events `completed:PROCESSED/PAID` |
| Ledger | pass `GRANT +1`. After the publish: the pass is `REDEEMED`, and the ledger shows `RESERVE -1` + `COMMIT 0` on the pass grant. **TOTAL stays 9** (an earmarked pass needs no card credit), and passes go back to 0. |
| Verify | status command, before and after the publish |
| Pass | all of the above; exactly 1 order, 1 payment and 1 pass; the earmark is reported before the publish |
| Fail | a second pass or payment; TOTAL decremented; any `MISMATCH` outcome; reconciliation problems; any non-Stripe checkout host |

### S1: general wallet purchase

| | |
|---|---|
| Start | buyer after S2: PREMIUM 0, TOTAL 9, 0 passes, 1 order |
| Browser | Wallet → "Buy a premium pass (AUD 2.99)" → pay → success: "Use it for any premium card. It doesn't expire." → View your wallet: "1 premium pass you bought…", with nothing set aside. |
| Card | 4242 4242 4242 4242 |
| Stripe | the same Customer is reused (still 1), plus 1 new session, paid, 299 AUD |
| Order / payment | order 2 `PAID`, purpose `general`, payments 1 |
| Ledger | `GRANT +1` (pass), `general` |
| Verify | status command; the wallet page text |
| Pass | passes 1 (general), 2 orders, 2 payments, Customer count unchanged |
| Fail | a new Customer; the pass shown as earmarked; any amount other than 299 aud |

*Keep this pass: S3 and S4 then show "Publish with 1 premium pass". Optionally publish once now to see the general-pass path (passes back to 0, TOTAL still 9).*

### S3: declined card, then success in the same session

| | |
|---|---|
| Start | buyer, as after S1 (counts noted) |
| Browser | Wallet → Buy. Pay with the decline card: Stripe shows "Your card was declined", and the page stays on Checkout. Change the card to 4242… and pay. |
| Cards | 4000 0000 0000 0002 (generic decline), then 4242 4242 4242 4242 |
| Stripe | 1 session, a PaymentIntent with one failed charge then one succeeded charge; one `checkout.session.completed` |
| Order / payment | 1 new order `PAID`, **payments 1** (only the successful charge is recorded) |
| Ledger | exactly 1 new `GRANT +1` |
| Verify | status command (between the two cards: the order is `PENDING`, payments 0, passes unchanged) |
| Pass | no grant or payment row for the declined attempt; one grant after success |
| Fail | any effect from the decline; two grants |

### S4: 3D Secure, fail then complete

| | |
|---|---|
| Start | buyer |
| Browser | Buy. Use the 3DS card and choose **Fail** in the authentication window: Checkout reports the failure and stays open. Pay again with the same card and choose **Complete**. |
| Card | 4000 0025 0000 3155 |
| Stripe | 1 session, paid after authentication; 1 `checkout.session.completed` |
| Order / payment | 1 new order `PAID`, payments 1 |
| Ledger | exactly 1 new `GRANT +1` |
| Verify | status command, after the failed authentication (`PENDING`, nothing granted) and after completion |
| Pass | as stated |
| Fail | a grant after the failed authentication; a duplicate grant |

### S5: cancel, then resume the same order

| | |
|---|---|
| Start | buyer |
| Browser | Buy. On Checkout click **← back** (the cancel link). The cancelled page shows "Checking this order…", then "No payment has been confirmed for this order…" (never "No payment was taken"). Click **Try again**: the **same** Checkout Session reopens. Pay. |
| Card | 4242 4242 4242 4242 |
| Stripe | 1 session only (it is reused), paid |
| Order / payment | 1 new order: `PENDING` after the cancel, then `PAID`; payments 1 |
| Ledger | 1 `GRANT +1` |
| Verify | status command after the cancel (same order id, session id unchanged) and after payment |
| Pass | one order and one session for the whole scenario; the cancelled page wording matches the verified status |
| Fail | a second order or session created by "Try again"; "No payment was taken" shown for a PENDING order |

### S7: duplicate webhook delivery

| | |
|---|---|
| Start | buyer, after S1 |
| Action (Terminal 3) | Take the `evt_` id of S1's `checkout.session.completed` from the listener output (Terminal 2). Then run: `npx tsx --conditions=react-server scripts/e2b-b5-webhook-replay.mts --event evt_… --mode resend`. Optionally also run `stripe events resend evt_…` (Stripe redelivers to the listener). |
| Card | none |
| Expected | the replay prints `200 {"received":true,"duplicate":true}` |
| Order / payment / ledger | unchanged: same counts, no new `GRANT`. The event shows as one row, already processed (attempt count may rise). |
| Verify | status command before and after; compare the counts |
| Pass | no change in passes, payments or ledger |
| Fail | any new grant or payment |

### S9: forged or unsigned webhooks

| | |
|---|---|
| Action | the same script with `--mode tamper` (payload changed after signing), then `--mode unsigned` |
| Expected | both print `400`; nothing is recorded |
| Verify | status command: unchanged |
| Pass | 400 twice, no change |
| Fail | anything other than 400, or any state change |

### S10: another user's order is invisible

| | |
|---|---|
| Start | signed in as `mawica-b5-other@example.test` (a separate browser profile or private window) |
| Browser | Open `http://localhost:3000/account/purchase/success?order=<buyer's order id from the status report>`, then the same with `/cancelled?order=…`. |
| Expected | The page shell loads, because the id is well formed and the user is signed in. The owner-only status API then returns **404**, exactly as for an unknown id. The success page shows "No payment found for this order". The cancelled page shows "We couldn’t check this order right now…". To confirm the 404 in the DevTools console: `(await fetch("/api/billing/orders/<id>")).status` → `404`. |
| Pass | no detail of the buyer's order is shown |
| Fail | any status, purpose or amount shown |

### S6: session expiry (no payment)

| | |
|---|---|
| Start | other user (`mawica-b5-other@example.test`), 0 orders |
| Browser | Wallet → Buy → reach Checkout, **do not pay**, close the tab. |
| Action (Terminal 3) | Read the full session id from the status command. Then run `stripe post /v1/checkout/sessions/<cs_…>/expire`. The alternative is `npm run billing:sweep -- expire-open`, which expires every open session. |
| Card | none |
| Stripe | session `expired`; listener: `checkout.session.expired` → 200 |
| Order / payment | order `EXPIRED`, reason `SESSION_EXPIRED`; payments 0 |
| Ledger | none |
| Verify | status command. Then open `/account/purchase/cancelled?order=<id>`: it shows "No payment was taken". |
| Pass | as stated, with no pass |
| Fail | a grant; the order stays `PENDING` after the event |

### S8: missed webhook, recovered by the sweep

| | |
|---|---|
| Start | other user |
| Action | Stop the listener (Ctrl-C in Terminal 2). Buy and pay with 4242. The success page polls and, after about 60 seconds, shows "Still processing…". The status command shows `PENDING`, 0 payments and no events. **Wait at least 5 minutes after the order's creation**, then run `npm run billing:sweep` (Terminal 3, after `source scripts/e2b-b5-env.sh`). Restart the listener afterwards. |
| Card | 4242 4242 4242 4242 |
| Expected sweep output | counts only, with 1 order applied as `PAID` |
| Order / payment | order `PAID`, payments 1; no StripeEvent rows for this session (fulfilment came through the sweep) |
| Ledger | `GRANT +1` |
| Late webhook | when the listener restarts, Stripe may still deliver the missed event. It must yield `ALREADY_PAID` with no second grant. |
| Pass | one grant in total, reconciliation 0 problems |
| Fail | nothing applied by the sweep; a second grant on the late webhook |

### S11: concurrent starts with the same Idempotency-Key

| | |
|---|---|
| Start | other user signed in at `http://localhost:3000/account/wallet` |
| Browser | DevTools console on that page (same origin, the session cookie is sent automatically). Paste the snippet below. |
| Expected console output | statuses: one `201` and two `200`; **one** distinct orderId; **one** distinct checkout host, `checkout.stripe.com` |
| Stripe | exactly 1 new Checkout Session (shared Stripe idempotency key `mawica-checkout-<orderId>`) |
| Order | 1 new `PENDING` order. Afterwards, expire it as in S6, or pay it. |
| Pass | as stated |
| Fail | more than one order or session; any 5xx |

```js
const k = crypto.randomUUID(); const go = () => fetch("/api/billing/checkout/premium-pass", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "Idempotency-Key": k }, body: JSON.stringify({ purpose: "general" }) }).then(async (r) => ({ s: r.status, b: await r.json() }));
const r = await Promise.all([go(), go(), go()]); console.log(r.map((x) => x.s).sort(), new Set(r.map((x) => x.b.orderId)).size, new Set(r.map((x) => x.b.checkoutUrl && new URL(x.b.checkoutUrl).host)));
```

### S12: account closed while a session is open, then paid (PAID_AFTER_CLOSURE)

| | |
|---|---|
| Start | `mawica-b5-closure@example.test`, signed in, 0 orders |
| Browser | Wallet → Buy → reach Checkout and **leave the tab open, unpaid**. |
| Action (Terminal 3) | Run the status command (note the wallet id). Then run: `npx tsx --conditions=react-server scripts/e2b-b5-close-account.mts --email mawica-b5-closure@example.test --confirm CLOSE-B5-TEST-ACCOUNT`. Expect `walletClosed: true`. The customer-facing deletion route stays gated off; this uses the real deletion service, which makes no Stripe call. |
| Browser | Return to the open Checkout tab and pay. |
| Card | 4242 4242 4242 4242 |
| Stripe | session paid, 299 AUD (D-3: payment is accepted, never dropped) |
| Order / payment | order `PAID`, reason `PAID_AFTER_CLOSURE`; payments 1 |
| Ledger | **no** `GRANT` (a closed wallet receives nothing). Finance matter: `PAYMENT_AFTER_CLOSURE OPEN 299`, for a manual refund decision; no automatic refund. |
| Verify | `npx tsx --conditions=react-server scripts/e2b-b5-status.mts --email mawica-b5-closure@example.test --account <wallet id>` |
| Pass | as stated; reconciliation shows no unexpected problem for the wallet |
| Fail | a pass granted to a closed wallet; the payment not recorded; no finance matter |

### S13: payment completed after the gates close (D-3), last scenario

| | |
|---|---|
| Start | other user |
| Browser | Buy → reach Checkout and **leave it unpaid**. |
| Action | Close the window: reverse the gate flip (§5, step 1) and let the dev server reload. Confirm `POST /api/billing/checkout/premium-pass` now returns 404 and the buy buttons are gone. |
| Browser | Pay in the still-open Checkout tab. |
| Card | 4242 4242 4242 4242 |
| Expected | the webhook is still processed (it is gate-independent): order `PAID`, payments 1, `GRANT +1`. Customers who paid are always fulfilled. The success page may 404 because it is gated, which is expected; use the status command. |
| Pass | fulfilled once, after the gates closed |
| Fail | payment recorded without a grant; webhook rejected |

**Window close:**
1. Run the rest of §5's reversal.
2. Roll back the key (§3.6).
3. Optionally run `npm run billing:sweep -- expire-open`.
4. Run the full suite on a fresh test database.
5. Write up the results as text.

---

## 7. STOP conditions (during the window)

Stop, close the window (§5 reversal plus §3.6) and report if any of these happens:
- A preflight `STOP` or `MISMATCH`.
- Any route returns 5xx at session creation, including Stripe rejecting the session parameters.
- Any checkout host other than `checkout.stripe.com`.
- Any amount other than 299 AUD.
- A `livemode: true` object.
- Any duplicate grant or payment.
- Any reconciliation problem that the scenario does not expect.
- Any `*_MISMATCH` outcome.
- Any secret appearing in output.

---

## 8. Approval requested

The owner's approval is requested to activate the test window. The order is:
1. §3: Key B, entered by the owner.
2. §5: apply the gate flip.
3. §4: start the app and the listener.
4. §6: run the scenarios.

Until approval: no gate is opened, no credential is changed, and no Stripe object is created.
