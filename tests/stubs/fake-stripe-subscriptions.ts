import Stripe from "stripe";
import type { StripeGateway } from "@/modules/billing/stripe-gateway";

/**
 * Test-only fake of the Stripe gateway for the subscription flows (E2C checkout, sync and sweep; E2D changes, schedules, cancellation
 * and Portal). No network; obviously fake Stripe-shaped ids only. Writes are recorded with their idempotency keys and replayed like
 * Stripe's idempotency (same key → first result, no second effect).
 */

/** For fakes of the E2B flows, which never manage subscriptions, refunds or disputes: any such call is a test failure. */
export const noSubscriptionWrites: Pick<StripeGateway, "listCompletedCheckoutSessions" | "listPaidSubscriptionInvoices" | "updateSubscription" | "cancelSubscription" | "retrieveSubscriptionSchedule" | "createSubscriptionSchedule" | "updateSubscriptionSchedule" | "releaseSubscriptionSchedule" | "createPortalSession" | "createRefund" | "retrieveRefund" | "retrieveCharge" | "retrieveDispute"> = {
  async listCompletedCheckoutSessions() { return { data: [], hasMore: false }; }, // P2D recovery: nothing to recover unless a test says so
  async listPaidSubscriptionInvoices() { throw new Error("invoice lists are not used here (D4)"); },
  async createRefund() { throw new Error("refunds are not used here (E2E)"); },
  async retrieveRefund() { throw new Error("refunds are not used here (E2E)"); },
  async retrieveCharge() { throw new Error("charges are not used here (E2E)"); },
  async retrieveDispute() { throw new Error("disputes are not used here (E2E)"); },
  async updateSubscription() { throw new Error("subscription writes are not used here (E2D)"); },
  async cancelSubscription() { throw new Error("subscription writes are not used here (E2D)"); },
  async retrieveSubscriptionSchedule() { throw new Error("subscription schedules are not used here (E2D)"); },
  async createSubscriptionSchedule() { throw new Error("subscription schedules are not used here (E2D)"); },
  async updateSubscriptionSchedule() { throw new Error("subscription schedules are not used here (E2D)"); },
  async releaseSubscriptionSchedule() { throw new Error("subscription schedules are not used here (E2D)"); },
  async createPortalSession() { throw new Error("the Customer Portal is not used here (E2D)"); },
};

export const DAY = 86_400;
let n = 0;
export const seq = () => `${Date.now().toString(36)}${(++n).toString(36)}`;
const dec = (v: string) => ({ toString: () => v }) as unknown as Stripe.Price["unit_amount_decimal"];
export const nowS = () => Math.floor(Date.now() / 1000);
export const PRICES = {
  plus_month: { id: "price_fake_plus_month", amount: 1000, interval: "month", lookup: "mawica_plus_month_aud_v1" },
  plus_year: { id: "price_fake_plus_year", amount: 6000, interval: "year", lookup: "mawica_plus_year_aud_v1" },
} as const;

type Sess = { params: Stripe.Checkout.SessionCreateParams; phase: "open" | "complete" | "expired"; sub: string | null };
export type Sub = { customer: string; price: string; status: string; cancelAtPeriodEnd: boolean; canceledAt: number | null; endedAt: number | null; latest: string | null; metadata: Record<string, string>;
  cancelAt?: number | null; schedule?: string | null; pendingPrice?: string | null; livemode?: boolean };
export type Inv = { sub: string; status: "paid" | "open" | "draft"; reason: string; amountPaid: number; attempts: number; paidAt: number | null; start: number; end: number; price: string; amount: number; currency: string;
  total?: number; extraLines?: { price: string; amount: number; start: number; end: number }[] };
/** E2D: one recorded Stripe write (op, object, params, idempotency key). */
export type Write = { op: string; id: string; params?: unknown; key?: string };
type Sched = { sub: string; status: string; metadata: Record<string, string>; phases: { price: string; start: number; end: number | null; duration?: string }[] };

export function fakeStripe() {
  const sessions = new Map<string, Sess>();
  const subs = new Map<string, Sub>();
  const invoices = new Map<string, Inv>();
  const customers = new Map<string, Stripe.Customer>();
  const schedules = new Map<string, Sched>();
  const calls = { create: 0, expire: 0, retrieveSub: 0, retrieveInv: 0, listInv: 0 };
  const writes: Write[] = [];
  const byKey = new Map<string, unknown>(); // Stripe idempotency: the same key returns the first result without a second effect
  /** E2D knobs: the next proration payment outcome; a write that fails (or applies and then times out) once. */
  const knobs: { updatePayment: "paid" | "failed"; failNext: null | "before" | "after"; portalUrl: string | null; refundStatus: string; invoicePageSize: number } = { updatePayment: "paid", failNext: null, portalUrl: null, refundStatus: "succeeded", invoicePageSize: 100 };
  /** E2E: charges (one per paid invoice: ch_fake_<invoice>), refunds and disputes. */
  const refunds = new Map<string, { charge: string; amount: number; status: string; metadata: Record<string, string>; created: number; failureReason: string | null }>();
  const disputes = new Map<string, { charge: string; amount: number; status: string; reason: string; created: number }>();
  const chargeOf = (invId: string) => `ch_fake_${invId}`;
  const invoiceOfCharge = (ch: string) => (ch.startsWith("ch_fake_") ? ch.slice("ch_fake_".length) : null);
  const buildRefund = (id: string): Stripe.Refund => {
    const r = refunds.get(id);
    if (!r) throw new Error("No such refund");
    return { id, object: "refund", amount: r.amount, currency: "aud", charge: r.charge, status: r.status, metadata: { ...r.metadata }, created: r.created, failure_reason: r.failureReason } as unknown as Stripe.Refund;
  };
  const buildCharge = (ch: string): Stripe.Charge => {
    const inv = invoices.get(invoiceOfCharge(ch) ?? "");
    if (!inv || inv.status !== "paid") throw new Error("No such charge");
    const rs = [...refunds.entries()].filter(([, r]) => r.charge === ch);
    return {
      id: ch, object: "charge", livemode: false, amount: inv.amountPaid, currency: "aud", disputed: [...disputes.values()].some((d) => d.charge === ch),
      amount_refunded: rs.filter(([, r]) => r.status === "succeeded" || r.status === "pending").reduce((a, [, r]) => a + r.amount, 0),
      refunds: { object: "list", data: rs.map(([rid]) => buildRefund(rid)) },
    } as unknown as Stripe.Charge;
  };
  const priceObj = (code: keyof typeof PRICES) => ({
    id: PRICES[code].id, object: "price", active: true, livemode: false, lookup_key: PRICES[code].lookup, currency: "aud", unit_amount: PRICES[code].amount,
    unit_amount_decimal: dec(String(PRICES[code].amount)), billing_scheme: "per_unit", type: "recurring", recurring: { interval: PRICES[code].interval, interval_count: 1 },
    metadata: { mawica_catalogue_code: code }, product: { id: "mawica_plus", object: "product", active: true },
  }) as unknown as Stripe.Price;
  const amountOf = (priceId: string) => Object.values(PRICES).find((p) => p.id === priceId)!.amount;
  const lengthOf = (priceId: string) => (priceId === PRICES.plus_year.id ? 365 * DAY : 30 * DAY);
  const buildSched = (id: string): Stripe.SubscriptionSchedule => {
    const sc = schedules.get(id);
    if (!sc) throw new Error("No such schedule");
    return {
      id, object: "subscription_schedule", livemode: false, status: sc.status, subscription: sc.sub, metadata: { ...sc.metadata }, end_behavior: "release",
      phases: sc.phases.map((p) => ({ start_date: p.start, end_date: p.end ?? p.start + 30 * DAY, items: [{ price: p.price, quantity: 1 }] })),
    } as unknown as Stripe.SubscriptionSchedule;
  };
  /** Records a write; with an idempotency key already seen, returns the first result (no second effect), like Stripe. */
  function once<T>(k: string, w: Write, effect: () => T): T {
    if (byKey.has(k)) return byKey.get(k) as T;
    if (knobs.failNext === "before") { knobs.failNext = null; throw new Error("fake Stripe: connection error"); }
    writes.push(w);
    const out = effect();
    byKey.set(k, out);
    if (knobs.failNext === "after") { knobs.failNext = null; throw new Error("fake Stripe: timeout after the request was applied"); }
    return out;
  }
  const buildSession = (id: string): Stripe.Checkout.Session => {
    const r = sessions.get(id);
    if (!r) throw new Error("No such checkout session");
    const price = (r.params.line_items![0] as { price: string }).price;
    return {
      id, object: "checkout.session", livemode: false, mode: "subscription", client_reference_id: r.params.client_reference_id, metadata: { ...r.params.metadata },
      customer: r.params.customer, amount_total: amountOf(price), currency: "aud", expires_at: r.params.expires_at, status: r.phase,
      url: r.phase === "open" ? `https://checkout.stripe.com/c/pay/${id}` : null, subscription: r.sub,
    } as unknown as Stripe.Checkout.Session;
  };
  const buildSub = (id: string): Stripe.Subscription => {
    const s = subs.get(id);
    if (!s) throw new Error("No such subscription");
    return {
      id, object: "subscription", livemode: s.livemode ?? false, customer: s.customer, status: s.status, cancel_at_period_end: s.cancelAtPeriodEnd, cancel_at: s.cancelAt ?? null,
      canceled_at: s.canceledAt, ended_at: s.endedAt, latest_invoice: s.latest, metadata: { ...s.metadata }, schedule: s.schedule ?? null,
      pending_update: s.pendingPrice ? { subscription_items: [{ price: { id: s.pendingPrice }, quantity: 1 }] } : null,
      items: { object: "list", data: [{ id: `si_fake_${id}`, quantity: 1, price: { id: s.price } }] },
    } as unknown as Stripe.Subscription;
  };
  const buildInv = (id: string): Stripe.Invoice => {
    const i = invoices.get(id);
    if (!i) throw new Error("No such invoice");
    return {
      id, object: "invoice", livemode: false, currency: i.currency, status: i.status, billing_reason: i.reason, amount_paid: i.amountPaid, total: i.total ?? i.amount, attempted: i.attempts > 0, attempt_count: i.attempts,
      status_transitions: { paid_at: i.paidAt, finalized_at: i.start, marked_uncollectible_at: null, voided_at: null },
      payments: { object: "list", data: i.status === "paid" && i.amountPaid > 0 ? [{ id: `inpay_fake_${id}`, status: "paid", amount_paid: i.amountPaid, status_transitions: { paid_at: i.paidAt },
        payment: { type: "payment_intent", payment_intent: { id: `pi_fake_${id}`, object: "payment_intent", latest_charge: chargeOf(id) } } }] : [] },
      parent: { type: "subscription_details", quote_details: null, subscription_details: { subscription: i.sub, metadata: subs.get(i.sub)?.metadata ?? null } },
      lines: { object: "list", data: [...(i.extraLines ?? []).map((l, k) => ({ id: `il_fake_${id}_x${k}`, amount: l.amount, period: { start: l.start, end: l.end }, pricing: { type: "price_details", price_details: { price: l.price, product: "mawica_plus" } } })),
        { id: `il_fake_${id}`, amount: i.amount, period: { start: i.start, end: i.end }, pricing: { type: "price_details", price_details: { price: i.price, product: "mawica_plus" } } }] },
    } as unknown as Stripe.Invoice;
  };
  const gateway: StripeGateway = {
    async retrieveOwnAccount() { return { id: "acct_fake0000000000000", country: "AU", default_currency: "aud", charges_enabled: true }; }, // P2B
    async listPricesByLookupKey(lookup) { return Object.entries(PRICES).filter(([, p]) => p.lookup === lookup).map(([c]) => priceObj(c as keyof typeof PRICES)); },
    async createCustomer({ accountId }, k) {
      if (!customers.has(k)) customers.set(k, { id: `cus_fake_${seq()}`, object: "customer", livemode: false, metadata: { mawica_account_id: accountId } } as unknown as Stripe.Customer);
      return customers.get(k)!;
    },
    async createCheckoutSession(params, k) {
      calls.create++;
      const existing = [...sessions.entries()].find(([, s]) => (s.params as { _k?: string })._k === k);
      if (existing) return buildSession(existing[0]); // Stripe idempotency: same key → same session
      const id = `cs_test_fake_${seq()}`;
      sessions.set(id, { params: { ...params, _k: k } as Stripe.Checkout.SessionCreateParams, phase: "open", sub: null });
      return buildSession(id);
    },
    async retrieveCheckoutSession(id) { return buildSession(id); },
    async listCompletedCheckoutSessions() { return { data: [], hasMore: false }; }, // subscription sessions are never Premium Pass orders
    async expireCheckoutSession(id) {
      calls.expire++;
      const r = sessions.get(id)!;
      if (r.phase === "open") r.phase = "expired";
      return buildSession(id);
    },
    async retrieveSubscription(id) { calls.retrieveSub++; return buildSub(id); },
    async retrieveInvoice(id) { calls.retrieveInv++; return buildInv(id); },
    async listPaidSubscriptionInvoices(subId, { createdGte, startingAfter }) {
      // Stripe: newest first, `created` = the invoice's start here; pages of `pageSize` (knob) so pagination is exercised.
      calls.listInv++;
      const all = [...invoices.entries()].filter(([, i]) => i.sub === subId && i.status === "paid" && i.start >= createdGte)
        .sort((a, b) => b[1].start - a[1].start || (a[0] < b[0] ? 1 : -1)).map(([id]) => id);
      const from = startingAfter ? all.indexOf(startingAfter) + 1 : 0;
      const page = all.slice(from, from + knobs.invoicePageSize);
      return { data: page.map((id) => ({ id, object: "invoice", status: "paid", livemode: false }) as unknown as Stripe.Invoice), hasMore: from + knobs.invoicePageSize < all.length };
    },
    async updateSubscription(id, params, k) {
      return once(k, { op: "update", id, params, key: k }, () => {
        const s = subs.get(id)!;
        if (params.cancel_at_period_end === true) Object.assign(s, { cancelAtPeriodEnd: true, canceledAt: nowS(), cancelAt: invoices.get(s.latest!)!.end });
        if (params.cancel_at_period_end === false) Object.assign(s, { cancelAtPeriodEnd: false, canceledAt: null, cancelAt: null });
        if (params.cancel_at === "") s.cancelAt = null;
        if (params.items) {
          // always_invoice + pending_if_incomplete: a proration invoice now; the new price applies only once it is paid.
          const target = (params.items[0] as { price: string }).price;
          const last = invoices.get(s.latest!)!;
          const t = nowS();
          const credit = -Math.round(last.amount * Math.max(0, last.end - t) / (last.end - last.start));
          const amount = amountOf(target);
          const paid = knobs.updatePayment === "paid";
          const invId = `in_fake_${seq()}`;
          invoices.set(invId, { sub: id, status: paid ? "paid" : "open", reason: "subscription_update", amountPaid: paid ? amount + credit : 0, attempts: 1, paidAt: paid ? t : null, start: t, end: t + lengthOf(target), price: target, amount, currency: "aud", total: amount + credit, extraLines: [{ price: last.price, amount: credit, start: t, end: last.end }] });
          s.latest = invId;
          if (paid) s.price = target; else s.pendingPrice = target;
        }
        return buildSub(id);
      });
    },
    async cancelSubscription(id, k) {
      return once(k, { op: "cancel", id, key: k }, () => { Object.assign(subs.get(id)!, { status: "canceled", endedAt: nowS(), canceledAt: nowS() }); return buildSub(id); });
    },
    async retrieveSubscriptionSchedule(id) { return buildSched(id); },
    async createSubscriptionSchedule(params, k) {
      return once(k, { op: "schedule.create", id: params.from_subscription!, params, key: k }, () => {
        const subId = params.from_subscription!;
        const s = subs.get(subId)!;
        const last = invoices.get(s.latest!)!;
        const id = `sub_sched_fake_${seq()}`;
        schedules.set(id, { sub: subId, status: "active", metadata: {}, phases: [{ price: s.price, start: last.start, end: last.end }] });
        s.schedule = id;
        return buildSched(id);
      });
    },
    async updateSubscriptionSchedule(id, params, k) {
      return once(k, { op: "schedule.update", id, params, key: k }, () => {
        const sc = schedules.get(id)!;
        if (sc.status !== "active") throw new Error("schedule is not active");
        if (params.metadata) sc.metadata = { ...(params.metadata as Record<string, string>) };
        if (params.phases) sc.phases = params.phases.map((p) => ({ price: (p.items[0] as { price: string }).price, start: Number(p.start_date ?? 0), end: typeof p.end_date === "number" ? p.end_date : null, duration: p.duration ? p.duration.interval : undefined }));
        return buildSched(id);
      });
    },
    async releaseSubscriptionSchedule(id, k) {
      return once(k, { op: "schedule.release", id, key: k }, () => {
        const sc = schedules.get(id)!;
        sc.status = "released";
        const s = subs.get(sc.sub)!;
        if (s.schedule === id) s.schedule = null;
        return buildSched(id);
      });
    },
    async createRefund(params, k) {
      return once(k, { op: "refund", id: params.charge, params, key: k }, () => {
        buildCharge(params.charge); // must exist
        const id = `re_fake_${seq()}`;
        refunds.set(id, { charge: params.charge, amount: params.amount, status: knobs.refundStatus, metadata: { ...params.metadata }, created: nowS(), failureReason: null });
        return buildRefund(id);
      });
    },
    async retrieveRefund(id) { return buildRefund(id); },
    async retrieveCharge(id) { return buildCharge(id); },
    async retrieveDispute(id) {
      const d = disputes.get(id);
      if (!d) throw new Error("No such dispute");
      return { id, object: "dispute", livemode: false, charge: d.charge, amount: d.amount, currency: "aud", status: d.status, reason: d.reason, created: d.created } as unknown as Stripe.Dispute;
    },
    async createPortalSession(params) {
      writes.push({ op: "portal", id: params.customer ?? "", params });
      return { id: `bps_fake_${seq()}`, object: "billing_portal.session", livemode: false, customer: params.customer, url: knobs.portalUrl ?? `https://billing.stripe.com/p/session/test_${seq()}` } as unknown as Stripe.BillingPortal.Session;
    },
  };
  /** The customer pays: Stripe creates the subscription and its first (paid) invoice. */
  const pay = (sessionId: string, opts: { paid?: boolean; amount?: number } = {}) => {
    const r = sessions.get(sessionId)!;
    const subId = `sub_fake_${seq()}`;
    const invId = `in_fake_${seq()}`;
    const price = (r.params.line_items![0] as { price: string }).price;
    const t = nowS();
    const len = price === PRICES.plus_year.id ? 365 * DAY : 30 * DAY;
    const paid = opts.paid ?? true;
    subs.set(subId, { customer: r.params.customer as string, price, status: paid ? "active" : "incomplete", cancelAtPeriodEnd: false, canceledAt: null, endedAt: null, latest: invId, metadata: { ...(r.params.subscription_data!.metadata as Record<string, string>) } });
    invoices.set(invId, { sub: subId, status: paid ? "paid" : "open", reason: "subscription_create", amountPaid: paid ? (opts.amount ?? amountOf(price)) : 0, attempts: 1, paidAt: paid ? t : null, start: t, end: t + len, price, amount: opts.amount ?? amountOf(price), currency: "aud" });
    r.phase = "complete";
    r.sub = subId;
    return { subId, invId };
  };
  /** The next period's invoice (renewal), paid or failed. */
  const renew = (subId: string, paid: boolean) => {
    const s = subs.get(subId)!;
    const last = invoices.get(s.latest!)!;
    const invId = `in_fake_${seq()}`;
    const sc = s.schedule ? schedules.get(s.schedule) : undefined;
    if (sc && sc.phases.length > 1 && sc.phases[0].end !== null && sc.phases[0].end <= last.end) {
      // The schedule moves the subscription to its next phase at the period boundary, then releases (end_behavior: release).
      s.price = sc.phases[1].price;
      sc.status = "released";
      s.schedule = null;
    }
    const price = s.price;
    const start = last.end;
    invoices.set(invId, { sub: subId, status: paid ? "paid" : "open", reason: "subscription_cycle", amountPaid: paid ? amountOf(price) : 0, attempts: 1, paidAt: paid ? nowS() : null, start, end: start + lengthOf(price), price, amount: amountOf(price), currency: "aud" });
    s.latest = invId;
    s.status = paid ? "active" : "past_due";
    return invId;
  };
  /** E2E helpers: a refund made outside Mawica (Dashboard), and a dispute opened by the card issuer. */
  const dashboardRefund = (charge: string, amount: number) => { const id = `re_fake_${seq()}`; refunds.set(id, { charge, amount, status: "succeeded", metadata: {}, created: nowS(), failureReason: null }); return id; };
  const openDispute = (charge: string, amount: number, status = "needs_response") => { const id = `dp_fake_${seq()}`; disputes.set(id, { charge, amount, status, reason: "fraudulent", created: nowS() }); return id; };
  return { gateway, calls, sessions, subs, invoices, schedules, writes, knobs, refunds, disputes, chargeOf, dashboardRefund, openDispute, pay, renew };
}
