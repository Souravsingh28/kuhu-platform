import { config, runtime } from "../config.ts";
import { all, insert, nextCounter, one, run, tx, update } from "../db/index.ts";
import { addMs, clock } from "../lib/clock.ts";
import { fmtDate, money } from "../lib/format.ts";
import { hmacHex, newId, safeEqual, shortCode } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { markOrderPaid, releaseOrderStock, restockOrder } from "./commerce.ts";
import { invalidateEntitlements } from "./entitlements.ts";
import { notify, sendEmail } from "./notify.ts";
import { getPlan } from "./plans.ts";
import { getSetting } from "./settings.ts";
import { activateMembership, applyRenewal, getSub, logSubEvent, type Interval, type Quote } from "./subscriptions.ts";
import { getProfile, getUser } from "./users.ts";

export interface CheckoutRow {
  id: string; user_id: string; kind: "membership" | "order" | "gift"; plan_id: string | null; interval: Interval | null;
  order_id: string | null; coupon_id: string | null; gift_email: string | null; gift_message: string | null;
  replaces_subscription_id: string | null; subtotal: number; credit: number; discount: number; tax: number; total: number;
  currency: string; status: "open" | "completed" | "failed" | "expired"; failure_reason: string | null;
  provider: string; provider_ref: string | null; created_at: string; expires_at: string; completed_at: string | null;
}
export interface PaymentRow {
  id: string; user_id: string; checkout_id: string | null; kind: string; subscription_id: string | null; order_id: string | null;
  amount: number; refunded_amount: number; currency: string; status: string; method: string | null; provider: string;
  provider_payment_id: string; created_at: string; updated_at: string;
}
export interface NormalizedEvent { id: string; type: string; data: Record<string, any> }

interface Provider {
  createPayment(cs: CheckoutRow): Promise<{ redirectUrl: string; providerRef?: string }>;
  verifyWebhook(raw: Buffer, headers: Record<string, string | string[] | undefined>): NormalizedEvent | null;
  refund(payment: PaymentRow, amount: number, refundId: string): Promise<void>;
}

export const getCheckout = (id: string) => one<CheckoutRow>("SELECT * FROM checkout_sessions WHERE id = ?", id);
export const getPayment = (id: string) => one<PaymentRow>("SELECT * FROM payments WHERE id = ?", id);
const header = (h: Record<string, string | string[] | undefined>, k: string) => { const v = h[k]; return Array.isArray(v) ? v[0] : v ?? ""; };

// ============ Mock hosted gateway (development & automated tests) ============
/** Simulated mandate behaviour for mock subscriptions: what the "bank" does at renewal time. */
export const mockMandate = { outcome: "succeed" as "succeed" | "fail" | "off" };

export async function deliverMockEvent(type: string, data: Record<string, unknown>, opts: { duplicate?: boolean } = {}) {
  const evt = { id: newId("evt"), type, data, created_at: clock.iso() };
  const body = JSON.stringify(evt);
  const send = () => fetch(`${runtime.internalUrl}/webhooks/payments/mock`, {
    method: "POST", headers: { "content-type": "application/json", "x-mock-signature": hmacHex(config.mockWebhookSecret, body) }, body,
  }).then((r) => r.status);
  const status = await send();
  if (opts.duplicate) await send();
  return { status, eventId: evt.id };
}

const mockProvider: Provider = {
  async createPayment(cs) { return { redirectUrl: `/mock-gateway/pay/${cs.id}`, providerRef: `mock_order_${cs.id.slice(4)}` }; },
  verifyWebhook(raw, headers) {
    const sig = header(headers, "x-mock-signature");
    if (!sig || !safeEqual(hmacHex(config.mockWebhookSecret, raw), sig)) return null;
    const evt = JSON.parse(raw.toString("utf8"));
    return typeof evt?.id === "string" && typeof evt?.type === "string" ? { id: evt.id, type: evt.type, data: evt.data ?? {} } : null;
  },
  async refund(payment, amount, refundId) {
    setTimeout(() => {
      deliverMockEvent("payment.refunded", { payment_id: payment.provider_payment_id, amount, refund_id: refundId }).catch((e) => console.error("mock refund webhook failed", e));
    }, 10);
  },
};

/** Gateway-side simulation of a customer completing (or failing) hosted checkout. */
export async function completeMockCheckout(checkoutId: string, outcome: "success" | "fail", method: string) {
  const cs = getCheckout(checkoutId);
  if (!cs || cs.status !== "open") return;
  if (outcome === "success") {
    await deliverMockEvent("payment.captured", { checkout_id: cs.id, payment_id: `pay_${newId("m").slice(2)}`, amount: cs.total, currency: cs.currency, method });
  } else {
    await deliverMockEvent("payment.failed", { checkout_id: cs.id, reason: "Payment declined by the bank (simulated)." });
  }
}

/** Mock e-mandate: charges mock subscriptions whose renewal is due (like a real gateway would). */
export async function runMockMandates() {
  if (mockMandate.outcome === "off") return;
  const due = all<{ id: string; plan_id: string; interval: Interval; scheduled_plan_id: string | null; scheduled_interval: Interval | null }>(
    "SELECT id, plan_id, interval, scheduled_plan_id, scheduled_interval FROM subscriptions WHERE status = 'past_due' AND provider = 'mock' AND source = 'purchase' AND cancel_at_period_end = 0",
  );
  for (const s of due) {
    const plan = getPlan(s.plan_id)!;
    const amount = s.interval === "year" ? plan.annual_price : plan.monthly_price;
    if (mockMandate.outcome === "succeed") await deliverMockEvent("subscription.renewed", { subscription_id: s.id, payment_id: `pay_${newId("r").slice(2)}`, amount, currency: plan.currency, method: "upi_autopay" });
    else await deliverMockEvent("subscription.renewal_failed", { subscription_id: s.id, reason: "Mandate debit failed (simulated)." });
  }
}

// ============ Razorpay adapter (requires credentials; verify current e-mandate rules before go-live) ============
const razorpayProvider: Provider = {
  async createPayment(cs) {
    const { keyId, keySecret } = config.razorpay;
    if (!keyId || !keySecret) throw new Error("Razorpay credentials are not configured.");
    const res = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}` },
      body: JSON.stringify({ amount: cs.total, currency: cs.currency, receipt: cs.id, notes: { checkout_id: cs.id, kind: cs.kind } }),
    });
    if (!res.ok) throw new Error(`Razorpay order failed (${res.status})`);
    const order = await res.json() as { id: string };
    return { redirectUrl: `/checkout/razorpay/${cs.id}`, providerRef: order.id };
  },
  verifyWebhook(raw, headers) {
    const secret = config.razorpay.webhookSecret;
    const sig = header(headers, "x-razorpay-signature");
    if (!secret || !sig || !safeEqual(hmacHex(secret, raw), sig)) return null;
    const body = JSON.parse(raw.toString("utf8"));
    const eventId = header(headers, "x-razorpay-event-id") || `${body.event}:${body.created_at}:${body.payload?.payment?.entity?.id ?? ""}`;
    const pay = body.payload?.payment?.entity;
    switch (body.event) {
      case "payment.captured": return { id: eventId, type: "payment.captured", data: { checkout_id: pay?.notes?.checkout_id, payment_id: pay?.id, amount: pay?.amount, currency: pay?.currency, method: pay?.method } };
      case "payment.failed": return { id: eventId, type: "payment.failed", data: { checkout_id: pay?.notes?.checkout_id, reason: pay?.error_description } };
      case "refund.processed": { const r = body.payload?.refund?.entity; return { id: eventId, type: "payment.refunded", data: { payment_id: r?.payment_id, amount: r?.amount, refund_id: r?.notes?.refund_id ?? r?.id } }; }
      case "payment.dispute.created": return { id: eventId, type: "payment.disputed", data: { payment_id: body.payload?.dispute?.entity?.payment_id } };
      case "payment.dispute.won": return { id: eventId, type: "payment.dispute_won", data: { payment_id: body.payload?.dispute?.entity?.payment_id } };
      case "subscription.charged": return { id: eventId, type: "subscription.renewed", data: { subscription_ref: body.payload?.subscription?.entity?.id, payment_id: pay?.id, amount: pay?.amount, currency: pay?.currency, method: pay?.method } };
      case "subscription.halted": return { id: eventId, type: "subscription.renewal_failed", data: { subscription_ref: body.payload?.subscription?.entity?.id } };
      default: return { id: eventId, type: `ignored.${body.event}`, data: {} };
    }
  },
  async refund(payment, amount, refundId) {
    const { keyId, keySecret } = config.razorpay;
    const res = await fetch(`https://api.razorpay.com/v1/payments/${payment.provider_payment_id}/refund`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}` },
      body: JSON.stringify({ amount, notes: { refund_id: refundId } }),
    });
    if (!res.ok) throw new Error(`Razorpay refund failed (${res.status})`);
  },
};

const PROVIDERS: Record<string, Provider> = { mock: mockProvider, razorpay: razorpayProvider };
const activeProvider = () => PROVIDERS[config.paymentProvider] ?? mockProvider;

// ============ Checkout creation ============
export async function startMembershipCheckout(userId: string, q: Quote): Promise<{ redirect: string }> {
  if (q.kind === "same") throw new Error("You already hold this membership.");
  if (q.total <= 0) {
    // Fully covered by credit/coupon: no money moves, so activate server-side without a gateway.
    const sub = activateMembership({ userId, planId: q.plan.id, interval: q.interval, source: "purchase", replacesId: q.existing?.id, provider: null, amount: 0 });
    if (q.coupon) run("UPDATE coupons SET redemptions = redemptions + 1 WHERE id = ?", q.coupon.id);
    logSubEvent(sub.id, "activated_without_payment", { coupon: q.coupon?.code ?? null, credit: q.credit });
    return { redirect: "/onboarding" };
  }
  const cs = createCheckoutRow({
    user_id: userId, kind: "membership", plan_id: q.plan.id, interval: q.interval, coupon_id: q.coupon?.id ?? null,
    replaces_subscription_id: q.existing?.id ?? null, subtotal: q.price, credit: q.credit, discount: q.discount, tax: q.tax,
    total: q.total, currency: q.plan.currency,
  });
  return beginProviderCheckout(cs);
}

export async function startGiftCheckout(userId: string, planId: string, interval: Interval, email: string, message: string) {
  const plan = getPlan(planId)!;
  const price = interval === "year" ? plan.annual_price : plan.monthly_price;
  const tax = plan.tax_behavior === "inclusive" ? Math.round((price * plan.tax_rate_bps) / (10_000 + plan.tax_rate_bps)) : Math.round((price * plan.tax_rate_bps) / 10_000);
  const total = plan.tax_behavior === "inclusive" ? price : price + tax;
  const cs = createCheckoutRow({ user_id: userId, kind: "gift", plan_id: planId, interval, gift_email: email, gift_message: message, subtotal: price, tax, total, currency: plan.currency });
  return beginProviderCheckout(cs);
}

export async function startOrderCheckout(userId: string, order: { id: string; subtotal: number; tax: number; total: number; currency: string }) {
  const cs = createCheckoutRow({ user_id: userId, kind: "order", order_id: order.id, subtotal: order.subtotal, tax: order.tax, total: order.total, currency: order.currency });
  return beginProviderCheckout(cs);
}

function createCheckoutRow(fields: Partial<CheckoutRow> & Pick<CheckoutRow, "user_id" | "kind" | "subtotal" | "total" | "currency">): CheckoutRow {
  const id = newId("cs");
  insert("checkout_sessions", {
    id, plan_id: null, interval: null, order_id: null, coupon_id: null, gift_email: null, gift_message: null,
    replaces_subscription_id: null, credit: 0, discount: 0, tax: 0, ...fields,
    status: "open", provider: config.paymentProvider, created_at: clock.iso(), expires_at: addMs(clock.iso(), 30 * 60_000),
  } as Record<string, string | number | null>);
  return getCheckout(id)!;
}

async function beginProviderCheckout(cs: CheckoutRow) {
  const { redirectUrl, providerRef } = await activeProvider().createPayment(cs);
  if (providerRef) update("checkout_sessions", cs.id, { provider_ref: providerRef });
  return { redirect: redirectUrl };
}

// ============ Webhooks (the only path that activates paid entitlements) ============
export function handleWebhook(providerName: string, raw: Buffer, headers: Record<string, string | string[] | undefined>): { status: number; body: Record<string, unknown> } {
  const provider = PROVIDERS[providerName];
  if (!provider) return { status: 404, body: { error: "unknown provider" } };
  let evt: NormalizedEvent | null = null;
  try { evt = provider.verifyWebhook(raw, headers); } catch { evt = null; }
  if (!evt) {
    audit(null, "webhook.rejected", { type: "provider", id: providerName }, { meta: { reason: "invalid signature" } });
    return { status: 401, body: { error: "invalid signature" } };
  }
  const existing = one<{ id: string; status: string }>("SELECT id, status FROM provider_events WHERE provider = ? AND event_id = ?", providerName, evt.id);
  if (existing && (existing.status === "processed" || existing.status === "ignored")) return { status: 200, body: { duplicate: true } };
  const rowId = existing?.id ?? newId("pev");
  if (!existing) insert("provider_events", { id: rowId, provider: providerName, event_id: evt.id, type: evt.type, payload: raw.toString("utf8"), status: "received", attempts: 0, received_at: clock.iso() });

  try {
    const outcome = tx(() => {
      const r = processEvent(providerName, evt!);
      run("UPDATE provider_events SET status = ?, attempts = attempts + 1, processed_at = ?, error = ? WHERE id = ?", r.ignored ? "ignored" : "processed", clock.iso(), r.note ?? null, rowId);
      return r;
    });
    return { status: 200, body: { ok: true, ...outcome } };
  } catch (e) {
    run("UPDATE provider_events SET status = 'failed', attempts = attempts + 1, error = ? WHERE id = ?", (e as Error).message, rowId);
    console.error("webhook processing failed", e);
    return { status: 500, body: { error: "processing failed" } }; // provider retries; retry is processed again
  }
}

function processEvent(provider: string, evt: NormalizedEvent): { ignored?: boolean; note?: string } {
  const d = evt.data;
  switch (evt.type) {
    case "payment.captured": return onCaptured(provider, d);
    case "payment.failed": {
      const cs = d.checkout_id ? getCheckout(String(d.checkout_id)) : undefined;
      if (!cs || cs.status !== "open") return { ignored: true, note: "no open checkout" };
      update("checkout_sessions", cs.id, { status: "failed", failure_reason: String(d.reason ?? "Payment failed") });
      if (cs.kind === "order" && cs.order_id) releaseOrderStock(cs.order_id, "payment_failed");
      notify(cs.user_id, { type: "payment", title: "Payment was not completed", body: String(d.reason ?? "Your bank declined the payment. No money was taken."), link: "/membership" });
      return {};
    }
    case "subscription.renewed": {
      const sub = findEventSubscription(d);
      if (!sub) return { ignored: true, note: "unknown subscription" };
      if (one("SELECT 1 FROM payments WHERE provider = ? AND provider_payment_id = ?", provider, String(d.payment_id))) return { ignored: true, note: "payment already recorded" };
      const payment = recordPayment({ userId: sub.user_id, kind: "membership", subscriptionId: sub.id, amount: Number(d.amount), currency: String(d.currency ?? "INR"), method: d.method, provider, providerPaymentId: String(d.payment_id) });
      if (!applyRenewal(sub, payment.id, payment.amount)) {
        requestRefund(payment.id, payment.amount, "Renewal charged after cancellation — automatic refund", null);
        return { note: "renewal for inactive subscription; refund requested" };
      }
      const plan = getPlan(getSub(sub.id)!.plan_id)!;
      const inv = createInvoice(payment, [{ description: `KUHU ${plan.label} membership renewal (${sub.interval}ly)`, amount: payment.amount }], { taxRateBps: plan.tax_rate_bps, behavior: plan.tax_behavior });
      emailReceipt(sub.user_id, inv.number, payment.amount, `KUHU ${plan.label} renewal`);
      notify(sub.user_id, { type: "payment", title: "Membership renewed", body: `Thank you — ${money(payment.amount)} received. Active through ${fmtDate(getSub(sub.id)!.current_period_end)}.`, link: "/account/membership" });
      return {};
    }
    case "subscription.renewal_failed": {
      const sub = findEventSubscription(d);
      if (!sub) return { ignored: true, note: "unknown subscription" };
      if (sub.status === "active") update("subscriptions", sub.id, { status: "past_due", updated_at: clock.iso() });
      logSubEvent(sub.id, "renewal_failed", { reason: d.reason ?? null });
      invalidateEntitlements(sub.user_id);
      const user = getUser(sub.user_id)!;
      const grace = getSetting("past_due_grace_days");
      notify(sub.user_id, { type: "payment", title: "We couldn't renew your membership", body: `Please update your payment method within ${grace} days to keep access.`, link: "/account/membership" });
      sendEmail(user.email, "Action needed: your KUHU renewal didn't go through", `We were unable to collect your renewal payment. Your access continues for a ${grace}-day grace period. Please renew from My KUHU → Membership.`, "renewal_failed");
      return {};
    }
    case "payment.refunded": return onRefunded(provider, d);
    case "payment.disputed": {
      const p = one<PaymentRow>("SELECT * FROM payments WHERE provider = ? AND provider_payment_id = ?", provider, String(d.payment_id));
      if (!p) return { ignored: true, note: "unknown payment" };
      if (p.status === "disputed") return { ignored: true, note: "already disputed" };
      update("payments", p.id, { status: "disputed", updated_at: clock.iso() });
      ledger(p.user_id, p.kind === "order" ? "commerce" : "membership", "dispute", -(p.amount - p.refunded_amount), p.currency, p.id);
      if (p.subscription_id && getSetting("dispute_policy") === "suspend") {
        update("subscriptions", p.subscription_id, { status: "disputed", updated_at: clock.iso() });
        logSubEvent(p.subscription_id, "disputed", { paymentId: p.id });
        invalidateEntitlements(p.user_id);
      }
      audit(null, "payment.disputed", { type: "payment", id: p.id });
      return {};
    }
    case "payment.dispute_won": {
      const p = one<PaymentRow>("SELECT * FROM payments WHERE provider = ? AND provider_payment_id = ?", provider, String(d.payment_id));
      if (!p || p.status !== "disputed") return { ignored: true, note: "not disputed" };
      update("payments", p.id, { status: p.refunded_amount ? "partially_refunded" : "captured", updated_at: clock.iso() });
      ledger(p.user_id, p.kind === "order" ? "commerce" : "membership", "dispute_won", p.amount - p.refunded_amount, p.currency, p.id);
      if (p.subscription_id) {
        const s = getSub(p.subscription_id);
        if (s?.status === "disputed") {
          update("subscriptions", s.id, { status: "active", updated_at: clock.iso() });
          logSubEvent(s.id, "dispute_resolved", { paymentId: p.id });
          invalidateEntitlements(p.user_id);
        }
      }
      return {};
    }
    default:
      return { ignored: true, note: `unhandled ${evt.type}` };
  }
}

function findEventSubscription(d: Record<string, any>) {
  const id = d.subscription_id ? String(d.subscription_id)
    : one<{ id: string }>("SELECT id FROM subscriptions WHERE provider_ref = ?", String(d.subscription_ref ?? ""))?.id;
  return id ? getSub(id) : undefined;
}

function onCaptured(provider: string, d: Record<string, any>) {
  const cs = d.checkout_id ? getCheckout(String(d.checkout_id)) : undefined;
  if (!cs) return { ignored: true, note: "unknown checkout" };
  if (cs.status === "completed") return { ignored: true, note: "checkout already completed" };
  if (one("SELECT 1 FROM payments WHERE provider = ? AND provider_payment_id = ?", provider, String(d.payment_id))) return { ignored: true, note: "payment already recorded" };

  const amount = Number(d.amount);
  const payment = recordPayment({ userId: cs.user_id, kind: cs.kind, checkoutId: cs.id, orderId: cs.order_id, amount, currency: String(d.currency ?? cs.currency), method: d.method, provider, providerPaymentId: String(d.payment_id) });
  if (amount !== cs.total) {
    update("checkout_sessions", cs.id, { status: "failed", failure_reason: "amount_mismatch" });
    requestRefund(payment.id, amount, `Amount mismatch: expected ${money(cs.total)}, received ${money(amount)}`, null);
    audit(null, "payment.amount_mismatch", { type: "payment", id: payment.id }, { meta: { expected: cs.total, received: amount } });
    return { note: "amount mismatch — not fulfilled, refund requested" };
  }
  update("checkout_sessions", cs.id, { status: "completed", completed_at: clock.iso() });
  if (cs.coupon_id) run("UPDATE coupons SET redemptions = redemptions + 1 WHERE id = ?", cs.coupon_id);

  if (cs.kind === "membership") {
    const plan = getPlan(cs.plan_id!)!;
    const sub = activateMembership({ userId: cs.user_id, planId: plan.id, interval: cs.interval!, source: "purchase", provider, paymentId: payment.id, replacesId: cs.replaces_subscription_id, amount });
    update("subscriptions", sub.id, { provider });
    update("payments", payment.id, { subscription_id: sub.id });
    const lines = [{ description: `KUHU ${plan.label} membership (${cs.interval === "year" ? "annual" : "monthly"})`, amount: cs.subtotal }];
    if (cs.credit) lines.push({ description: "Credit for unused time on previous plan", amount: -cs.credit });
    if (cs.discount) lines.push({ description: "Offer applied", amount: -cs.discount });
    const inv = createInvoice(payment, lines, { taxRateBps: plan.tax_rate_bps, behavior: plan.tax_behavior, discount: cs.discount });
    emailReceipt(cs.user_id, inv.number, amount, `KUHU ${plan.label} membership`);
  } else if (cs.kind === "gift") {
    const plan = getPlan(cs.plan_id!)!;
    const code = `GIFT-${shortCode(10)}`;
    insert("invitations", {
      id: newId("inv"), code, kind: "gift", plan_id: plan.id, email: cs.gift_email, duration_days: cs.interval === "year" ? 365 : 30,
      message: cs.gift_message ?? "", max_uses: 1, uses: 0, purchaser_id: cs.user_id, created_at: clock.iso(),
      expires_at: addMs(clock.iso(), 365 * 86_400_000),
    });
    const inv = createInvoice(payment, [{ description: `Gift: KUHU ${plan.label} (${cs.interval === "year" ? "1 year" : "1 month"})`, amount: cs.subtotal }], { taxRateBps: plan.tax_rate_bps, behavior: plan.tax_behavior });
    emailReceipt(cs.user_id, inv.number, amount, `Gift membership — ${plan.label}`);
    const from = getProfile(cs.user_id)?.display_name ?? "A KUHU member";
    if (cs.gift_email) sendEmail(cs.gift_email, `${from} has gifted you a KUHU membership`,
      `${from} has gifted you KUHU ${plan.label}.\n\n${cs.gift_message ? `"${cs.gift_message}"\n\n` : ""}Redeem your gift: ${runtime.baseUrl}/gift/${code}`, "gift");
    notify(cs.user_id, { type: "payment", title: "Your gift is on its way", body: `Gift code ${code} was sent to ${cs.gift_email}.`, link: "/account/membership" });
  } else if (cs.kind === "order" && cs.order_id) {
    const items = markOrderPaid(cs.order_id, payment.id);
    const inv = createInvoice(payment, items.map((i) => ({ description: `${i.name} × ${i.qty}`, amount: i.unit_price * i.qty })), { taxRateBps: 0, behavior: "inclusive", taxOverride: cs.tax, shipping: cs.total - cs.subtotal - cs.tax });
    emailReceipt(cs.user_id, inv.number, amount, "KUHU shop order");
  }
  return {};
}

function onRefunded(provider: string, d: Record<string, any>) {
  const p = one<PaymentRow>("SELECT * FROM payments WHERE provider = ? AND provider_payment_id = ?", provider, String(d.payment_id));
  if (!p) return { ignored: true, note: "unknown payment" };
  const refund = d.refund_id ? one<{ id: string; status: string; amount: number }>("SELECT id, status, amount FROM refunds WHERE id = ?", String(d.refund_id)) : undefined;
  if (refund?.status === "processed") return { ignored: true, note: "refund already processed" };
  const amount = Math.min(Number(d.amount), p.amount - p.refunded_amount);
  if (amount <= 0) return { ignored: true, note: "nothing left to refund" };
  const refunded = p.refunded_amount + amount;
  const full = refunded >= p.amount;
  update("payments", p.id, { refunded_amount: refunded, status: full ? "refunded" : "partially_refunded", updated_at: clock.iso() });
  if (refund) update("refunds", refund.id, { status: "processed", updated_at: clock.iso() });
  else insert("refunds", { id: newId("rfd"), payment_id: p.id, amount, reason: "Refunded at provider", status: "processed", created_at: clock.iso(), updated_at: clock.iso() });
  ledger(p.user_id, p.kind === "order" ? "commerce" : "membership", "refund", -amount, p.currency, p.id);

  if (p.subscription_id && full) {
    update("subscriptions", p.subscription_id, { status: "refunded", updated_at: clock.iso() });
    logSubEvent(p.subscription_id, "refunded", { paymentId: p.id, amount });
    invalidateEntitlements(p.user_id);
  }
  if (p.order_id && full) restockOrder(p.order_id);
  notify(p.user_id, { type: "payment", title: "Refund processed", body: `${money(amount)} has been refunded to your original payment method.`, link: "/account/membership" });
  return {};
}

// ============ ledger, payments, invoices ============
function recordPayment(i: { userId: string; kind: string; checkoutId?: string | null; subscriptionId?: string | null; orderId?: string | null; amount: number; currency: string; method?: unknown; provider: string; providerPaymentId: string }): PaymentRow {
  const id = newId("pay");
  insert("payments", {
    id, user_id: i.userId, checkout_id: i.checkoutId ?? null, kind: i.kind, subscription_id: i.subscriptionId ?? null, order_id: i.orderId ?? null,
    amount: i.amount, refunded_amount: 0, currency: i.currency, status: "captured", method: i.method ? String(i.method) : null,
    provider: i.provider, provider_payment_id: i.providerPaymentId, created_at: clock.iso(), updated_at: clock.iso(),
  });
  ledger(i.userId, i.kind === "order" ? "commerce" : "membership", "charge", i.amount, i.currency, id);
  return getPayment(id)!;
}

function ledger(userId: string, ledgerName: "membership" | "commerce", type: string, amount: number, currency: string, paymentId: string) {
  insert("ledger_entries", { id: newId("led"), user_id: userId, ledger: ledgerName, entry_type: type, amount, currency, payment_id: paymentId, created_at: clock.iso() });
}

function financialYear(d: Date) {
  const ist = new Date(d.getTime() + 5.5 * 3_600_000);
  const y = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, "0")}`;
}

function createInvoice(
  payment: PaymentRow, lines: { description: string; amount: number }[],
  opts: { taxRateBps: number; behavior: "inclusive" | "exclusive"; discount?: number; taxOverride?: number; shipping?: number },
) {
  const fy = financialYear(clock.now());
  const number = `KUHU/${fy}/${String(nextCounter(`invoice:${fy}`)).padStart(6, "0")}`;
  const tax = opts.taxOverride ?? (opts.behavior === "inclusive"
    ? Math.round((payment.amount * opts.taxRateBps) / (10_000 + opts.taxRateBps))
    : payment.amount - Math.round(payment.amount / (1 + opts.taxRateBps / 10_000)));
  const allLines = opts.shipping ? [...lines, { description: "Shipping", amount: opts.shipping }] : lines;
  const user = getUser(payment.user_id)!;
  insert("invoices", {
    id: newId("invc"), number, user_id: payment.user_id, payment_id: payment.id, kind: payment.kind, lines: JSON.stringify(allLines),
    subtotal: payment.amount - tax, discount: opts.discount ?? 0, tax, total: payment.amount, currency: payment.currency,
    billing_name: getProfile(payment.user_id)?.display_name ?? "", billing_email: user.email, issued_at: clock.iso(),
  });
  return { number };
}

function emailReceipt(userId: string, invoiceNumber: string, amount: number, what: string) {
  const user = getUser(userId);
  if (!user) return;
  sendEmail(user.email, `Receipt ${invoiceNumber} — ${what}`, `Thank you. We received ${money(amount)} for ${what}.\nInvoice: ${invoiceNumber}\n\nView or download it any time from My KUHU → Membership → Receipts.`, "receipt");
}

// ============ refunds ============
export function requestRefund(paymentId: string, amount: number, reason: string, actorId: string | null) {
  const p = getPayment(paymentId);
  if (!p) throw new Error("Payment not found.");
  const pending = one<{ s: number }>("SELECT COALESCE(SUM(amount), 0) AS s FROM refunds WHERE payment_id = ? AND status IN ('requested','approved')", paymentId)?.s ?? 0;
  const available = p.amount - p.refunded_amount - pending;
  if (amount <= 0 || amount > available) throw new Error(`Refund must be between ₹0 and ${money(available)}.`);
  const id = newId("rfd");
  insert("refunds", { id, payment_id: paymentId, amount, reason, status: "requested", requested_by: actorId, created_at: clock.iso(), updated_at: clock.iso() });
  audit(actorId, "refund.requested", { type: "payment", id: paymentId }, { meta: { refundId: id, amount, reason } });
  return id;
}

export async function approveRefund(refundId: string, actorId: string) {
  const r = one<{ id: string; payment_id: string; amount: number; status: string; requested_by: string | null }>("SELECT * FROM refunds WHERE id = ?", refundId);
  if (!r || r.status !== "requested") throw new Error("Refund is not awaiting approval.");
  const p = getPayment(r.payment_id)!;
  update("refunds", r.id, { status: "approved", approved_by: actorId, updated_at: clock.iso() });
  audit(actorId, "refund.approved", { type: "payment", id: p.id }, { meta: { refundId, amount: r.amount } });
  await PROVIDERS[p.provider].refund(p, r.amount, r.id);
}

export function rejectRefund(refundId: string, actorId: string) {
  update("refunds", refundId, { status: "rejected", approved_by: actorId, updated_at: clock.iso() });
  audit(actorId, "refund.rejected", { type: "refund", id: refundId });
}

/** Expires abandoned checkouts and releases reserved stock. */
export function expireCheckouts() {
  for (const cs of all<CheckoutRow>("SELECT * FROM checkout_sessions WHERE status = 'open' AND expires_at <= ?", clock.iso())) {
    update("checkout_sessions", cs.id, { status: "expired" });
    if (cs.kind === "order" && cs.order_id) releaseOrderStock(cs.order_id, "checkout_expired");
  }
}

export const invoicesFor = (userId: string) =>
  all<{ id: string; number: string; kind: string; total: number; currency: string; issued_at: string; payment_status: string }>(
    "SELECT i.id, i.number, i.kind, i.total, i.currency, i.issued_at, p.status AS payment_status FROM invoices i JOIN payments p ON p.id = i.payment_id WHERE i.user_id = ? ORDER BY i.issued_at DESC", userId,
  );
