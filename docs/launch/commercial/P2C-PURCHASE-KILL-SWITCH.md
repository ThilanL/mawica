# P2C: emergency purchase kill switch (owner decision O-5)

## What it is

`MAWICA_NEW_PURCHASES` is a server-only environment variable on the web app.
- New purchases are possible only while it is **exactly** `open`.
- Every other value closes them: unset, empty, `closed`, `OPEN`, `1` and so on. This is fail closed.
- It is never read from a request.

Code: `src/modules/billing/purchase-gate.ts` (`newPurchasesOpen`), with tests in `tests/p2c-payment-controls.test.ts` and `tests/e2d-subscription-management.test.ts`.

| Closed by the switch (new charges) | Never affected by the switch |
|---|---|
| Premium Pass Checkout (`POST /api/billing/checkout/premium-pass` → 503 `PURCHASES_PAUSED`) | Membership page and subscription status |
| Plus Checkout (`POST /api/billing/checkout/subscription` → 503 `PURCHASES_PAUSED`) | Move to Free (cancel at period end) and Keep Plus |
| Monthly → annual upgrade (charges now; `POST …/subscription/change` → 503 `PURCHASES_PAUSED`) | Annual → monthly at renewal; withdrawing a change |
| Buy buttons on the wallet, create and membership pages (hidden) | Customer Portal (payment method, invoices) |
| | Purchase return pages and order status for payments already in flight |
| | Stripe webhooks and fulfilment, reconciliation and sweeps, refunds, disputes, account deletion |

**It is not the only gate.** The switch can only *close*. Opening it does nothing unless the environment's billing path is already configured and approved: the code gates and runtime guard, or the staging path, or, after P2B, the production live path.

## Activation procedure (close new purchases)

**Production.** This applies only once live payments exist (after P2B/P2D); today production has no Stripe at all. The variable will be carried by `infra/production/prod.sh` exactly like `TURNSTILE_ENABLED`, with a `PURCHASES=open|closed` input and the live value carried forward. That wiring is part of P2D and is **not applied**.

1. **OWNER:** `PURCHASES=closed APPROVED=yes … infra/production/prod.sh web <current tag>`. This is the same tag, so it creates a new revision with only the variable changed.
2. **Claude (read-only):** new revision Healthy and serving 100 %; `POST /api/billing/checkout/premium-pass` (signed in) → 503 `PURCHASES_PAUSED`; `GET /api/billing/subscription` → 200; Stripe webhook test event → 200.
3. Record the times of steps 1 and 2. That is the measured disablement time.

**Staging.** The P2C build fails closed on staging until `infra/staging` carries the switch. Prepared in P2D: a `NEW_PURCHASES=open|closed` input, default `closed`. A future staging window needs `NEW_PURCHASES=open` in addition to `STAGING_SANDBOX_PAYMENTS=1`.

**Local sandbox window:** add `MAWICA_NEW_PURCHASES=open` to `.env.local` together with the gate-flip patch. Remove it when the window closes.

## Recovery (re-open)

The same command with `PURCHASES=open`, after the owner approves. In-flight payments never needed re-opening: they settle through webhooks and reconciliation while closed.

## Measured recovery time

**Not yet measured.** It is a revision update of the web app. The 9 Dec traffic promotions took about 1 minute; a new revision with an env change typically takes 1–3 minutes to become Ready. It will be **measured on staging** (P2D, once the staging infrastructure carries the switch) and **in production during P4** (EM-1 in the audit's acceptance matrix). Both measurements are recorded here.
