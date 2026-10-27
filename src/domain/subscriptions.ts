import { all, insert, one, parseJson, run, tx, update } from "../db/index.ts";
import { addDays, addInterval, clock } from "../lib/clock.ts";
import { fmtDate, money } from "../lib/format.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { entitledSubscriptions, invalidateEntitlements } from "./entitlements.ts";
import { notify, sendEmail } from "./notify.ts";
import { getPlan, priceFor, taxBreakdown, type PlanRow } from "./plans.ts";
import { getSetting } from "./settings.ts";
import { getUser } from "./users.ts";

export type SubStatus = "pending" | "trialing" | "active" | "past_due" | "canceled" | "expired" | "refunded" | "disputed";
export type Interval = "month" | "year";

export interface SubRow {
  id: string; user_id: string; plan_id: string; plan_version: number; status: SubStatus; interval: Interval;
  source: "purchase" | "grant" | "gift" | "trial" | "invite"; current_period_start: string | null; current_period_end: string | null;
  cancel_at_period_end: number; canceled_at: string | null; scheduled_plan_id: string | null; scheduled_interval: Interval | null;
  provider: string | null; provider_ref: string | null; note: string; created_at: string; updated_at: string;
}

export const STATUS_LABEL: Record<SubStatus, string> = {
  pending: "Pending payment", trialing: "Trial", active: "Active", past_due: "Renewal due", canceled: "Canceled",
  expired: "Expired", refunded: "Refunded", disputed: "On hold (payment dispute)",
};

export const getSub = (id: string) => one<SubRow>("SELECT * FROM subscriptions WHERE id = ?", id);

export function logSubEvent(subId: string, type: string, data: Record<string, unknown> = {}, actorId: string | null = null) {
  insert("subscription_events", { id: newId("sev"), subscription_id: subId, type, data: JSON.stringify(data), actor_id: actorId, created_at: clock.iso() });
}

/** The subscription that currently grants access, otherwise the most recent one (for history/limited state). */
export function currentSubscription(userId: string): SubRow | undefined {
  const top = entitledSubscriptions(userId)[0];
  if (top) return getSub(top.id);
  return one<SubRow>("SELECT * FROM subscriptions WHERE user_id = ? AND status != 'pending' ORDER BY updated_at DESC LIMIT 1", userId);
}

export const hadTrial = (userId: string) => Boolean(one("SELECT 1 FROM subscriptions WHERE user_id = ? AND source = 'trial'", userId));

export function membershipTimeline(userId: string) {
  return all<{ type: string; data: string; created_at: string; plan_label: string; actor_id: string | null }>(
    `SELECT e.type, e.data, e.created_at, e.actor_id, p.label AS plan_label FROM subscription_events e
       JOIN subscriptions s ON s.id = e.subscription_id JOIN plans p ON p.id = s.plan_id
      WHERE s.user_id = ? ORDER BY e.created_at DESC`, userId,
  ).map((e) => ({ ...e, data: parseJson<Record<string, unknown>>(e.data, {}) }));
}

// ---------------- quotes, proration and coupons ----------------
export interface CouponRow {
  id: string; code: string; description: string; percent_off: number | null; amount_off: number | null; plan_ids: string;
  max_redemptions: number | null; redemptions: number; expires_at: string | null; active: number;
}

export function validateCoupon(code: string, planId: string): { coupon?: CouponRow; error?: string } {
  if (!code) return {};
  const c = one<CouponRow>("SELECT * FROM coupons WHERE code = ?", code.trim());
  if (!c || !c.active) return { error: "That code isn't valid." };
  if (c.expires_at && c.expires_at <= clock.iso()) return { error: "That code has expired." };
  if (c.max_redemptions !== null && c.redemptions >= c.max_redemptions) return { error: "That code has been fully redeemed." };
  const plans = parseJson<string[]>(c.plan_ids, []);
  if (plans.length && !plans.includes(planId)) return { error: "That code doesn't apply to this plan." };
  return { coupon: c };
}

export interface Quote {
  kind: "new" | "upgrade" | "downgrade" | "same" | "renew";
  plan: PlanRow;
  interval: Interval;
  price: number;
  credit: number;
  discount: number;
  subtotal: number;
  tax: number;
  total: number;
  coupon?: CouponRow;
  couponError?: string;
  existing?: SubRow;
  existingPlan?: PlanRow;
}

export function quote(userId: string | null, plan: PlanRow, interval: Interval, couponCode = ""): Quote {
  const price = priceFor(plan, interval);
  const existing = userId ? currentSubscription(userId) : undefined;
  const entitled = existing && ["active", "trialing", "past_due"].includes(existing.status) ? existing : undefined;
  const existingPlan = entitled ? getPlan(entitled.plan_id) : undefined;
  let kind: Quote["kind"] = "new";
  let credit = 0;

  if (entitled && existingPlan) {
    const yearlyUpgrade = existingPlan.id === plan.id && entitled.interval === "month" && interval === "year";
    if (existingPlan.id === plan.id && entitled.interval === interval) kind = entitled.status === "past_due" ? "renew" : "same";
    else if (plan.rank > existingPlan.rank || yearlyUpgrade) kind = "upgrade";
    else kind = "downgrade";

    if (kind === "upgrade" && entitled.source === "purchase" && entitled.current_period_start && entitled.current_period_end) {
      const start = Date.parse(entitled.current_period_start), end = Date.parse(entitled.current_period_end);
      const remaining = Math.max(0, Math.min(1, (end - clock.ms()) / Math.max(1, end - start)));
      credit = Math.min(price, Math.round(priceFor(existingPlan, entitled.interval) * remaining));
    }
  }

  const { coupon, error } = validateCoupon(couponCode, plan.id);
  const afterCredit = Math.max(0, price - credit);
  let discount = 0;
  if (coupon) discount = Math.min(afterCredit, coupon.percent_off ? Math.round((afterCredit * coupon.percent_off) / 100) : coupon.amount_off ?? 0);
  const chargeable = afterCredit - discount;
  const t = taxBreakdown(chargeable, plan.tax_rate_bps, plan.tax_behavior);
  return {
    kind, plan, interval, price, credit, discount, subtotal: chargeable, tax: t.tax, total: t.total,
    coupon, couponError: error, existing: entitled, existingPlan,
  };
}

// ---------------- activation & lifecycle transitions ----------------
export function activateMembership(input: {
  userId: string; planId: string; interval: Interval; source: SubRow["source"]; provider?: string | null;
  paymentId?: string | null; replacesId?: string | null; days?: number; actorId?: string | null; note?: string; amount?: number;
}): SubRow {
  const now = clock.iso();
  const plan = getPlan(input.planId)!;
  const result = tx(() => {
    if (input.replacesId) {
      const old = getSub(input.replacesId);
      if (old && old.plan_id === input.planId && old.interval === input.interval && ["past_due", "active"].includes(old.status)) {
        // Paying a renewal that is due on the same plan: extend instead of creating a new subscription.
        const from = old.current_period_end && old.current_period_end > now ? old.current_period_end : now;
        update("subscriptions", old.id, { status: "active", current_period_start: from, current_period_end: addInterval(from, old.interval), updated_at: now });
        logSubEvent(old.id, "renewed", { paymentId: input.paymentId, amount: input.amount }, input.actorId ?? null);
        return getSub(old.id)!;
      }
      if (old && ["active", "trialing", "past_due"].includes(old.status)) {
        update("subscriptions", old.id, { status: "canceled", canceled_at: now, cancel_at_period_end: 0, note: `Replaced by ${plan.label}`, updated_at: now });
        logSubEvent(old.id, "replaced", { toPlan: plan.label }, input.actorId ?? null);
      }
    }
    const id = newId("sub");
    const end = input.days ? addDays(now, input.days) : addInterval(now, input.interval);
    insert("subscriptions", {
      id, user_id: input.userId, plan_id: plan.id, plan_version: plan.current_version,
      status: input.source === "trial" ? "trialing" : "active", interval: input.interval, source: input.source,
      current_period_start: now, current_period_end: end, cancel_at_period_end: 0, provider: input.provider ?? null,
      note: input.note ?? "", created_at: now, updated_at: now,
    });
    logSubEvent(id, "activated", { source: input.source, paymentId: input.paymentId ?? null, amount: input.amount ?? null, planVersion: plan.current_version }, input.actorId ?? null);
    return getSub(id)!;
  });
  invalidateEntitlements(input.userId);
  notify(input.userId, {
    type: "membership", title: `Welcome to KUHU ${plan.label}`,
    body: `Your membership is active through ${fmtDate(result.current_period_end)}.`, link: "/home",
  });
  return result;
}

export function cancelAtPeriodEnd(subId: string, actorId: string | null, reason = "") {
  const s = getSub(subId);
  if (!s || !["active", "trialing", "past_due"].includes(s.status)) throw new Error("No active membership to cancel.");
  tx(() => {
    update("subscriptions", subId, { cancel_at_period_end: 1, canceled_at: clock.iso(), scheduled_plan_id: null, scheduled_interval: null, updated_at: clock.iso() });
    logSubEvent(subId, "cancel_scheduled", { reason, accessThrough: s.current_period_end }, actorId);
  });
  const user = getUser(s.user_id)!;
  sendEmail(user.email, "Your KUHU membership will not renew",
    `Your membership has been set to end. You keep full access through ${fmtDate(s.current_period_end)}, and you will not be charged again.\n\nChanged your mind? You can resume any time before then from My KUHU → Membership.`, "cancel");
  invalidateEntitlements(s.user_id);
  return getSub(subId)!;
}

export function resumeSubscription(subId: string, actorId: string | null) {
  const s = getSub(subId);
  if (!s || !s.cancel_at_period_end || !["active", "trialing", "past_due"].includes(s.status)) throw new Error("Nothing to resume.");
  if (s.source !== "purchase") throw new Error("Complimentary and gifted memberships end on their set date.");
  update("subscriptions", subId, { cancel_at_period_end: 0, canceled_at: null, updated_at: clock.iso() });
  logSubEvent(subId, "resumed", {}, actorId);
  invalidateEntitlements(s.user_id);
}

/** Downgrades take effect at the end of the paid period; the member keeps current benefits until then. */
export function scheduleDowngrade(subId: string, planId: string, interval: Interval, actorId: string | null) {
  const s = getSub(subId)!;
  const plan = getPlan(planId)!;
  update("subscriptions", subId, { scheduled_plan_id: planId, scheduled_interval: interval, cancel_at_period_end: 0, updated_at: clock.iso() });
  logSubEvent(subId, "downgrade_scheduled", { toPlan: plan.label, effective: s.current_period_end }, actorId);
  notify(s.user_id, { type: "membership", title: `Change to ${plan.label} scheduled`, body: `Your plan changes on ${fmtDate(s.current_period_end)}. Until then you keep your current benefits.`, link: "/account/membership" });
}

export function cancelScheduledChange(subId: string, actorId: string | null) {
  update("subscriptions", subId, { scheduled_plan_id: null, scheduled_interval: null, updated_at: clock.iso() });
  logSubEvent(subId, "scheduled_change_removed", {}, actorId);
}

/** Staff-initiated immediate termination (e.g. fraud). Normal member cancellation uses cancelAtPeriodEnd. */
export function terminateNow(subId: string, actorId: string, reason: string) {
  const s = getSub(subId)!;
  tx(() => {
    update("subscriptions", subId, { status: "canceled", canceled_at: clock.iso(), note: reason, updated_at: clock.iso() });
    logSubEvent(subId, "terminated", { reason }, actorId);
    audit(actorId, "subscription.terminated", { type: "subscription", id: subId }, { meta: { reason } });
  });
  invalidateEntitlements(s.user_id);
}

export function grantComplimentary(userId: string, planId: string, days: number, actorId: string, reason: string) {
  const sub = activateMembership({ userId, planId, interval: "month", source: "grant", days, actorId, note: reason });
  audit(actorId, "membership.granted", { type: "user", id: userId }, { meta: { planId, days, reason } });
  return sub;
}

export function startTrial(userId: string, plan: PlanRow) {
  if (!plan.trial_days) throw new Error("This plan has no trial.");
  if (hadTrial(userId)) throw new Error("You have already used a trial.");
  if (currentSubscription(userId) && entitledSubscriptions(userId).length) throw new Error("You already have an active membership.");
  return activateMembership({ userId, planId: plan.id, interval: "month", source: "trial", days: plan.trial_days });
}

export function expire(sub: SubRow, reason: string) {
  const plan = getPlan(sub.plan_id)!;
  update("subscriptions", sub.id, { status: "expired", updated_at: clock.iso() });
  logSubEvent(sub.id, "expired", { reason });
  invalidateEntitlements(sub.user_id);
  const user = getUser(sub.user_id);
  notify(sub.user_id, { type: "membership", title: `Your ${plan.label} membership has ended`, body: "Your account, receipts and history remain available. Renew any time.", link: "/membership" });
  if (user?.status === "active") sendEmail(user.email, `Your KUHU ${plan.label} membership has ended`,
    `Your membership ended on ${fmtDate(sub.current_period_end)}. Your account, receipts and history remain available, and you can rejoin any time.`, "expired");
}

/**
 * Periodic lifecycle job: due renewals, grace-period expiry and scheduled plan changes.
 * Paid renewals themselves arrive as verified gateway webhooks (see payments.ts).
 */
export function runSubscriptionLifecycle() {
  const now = clock.iso();
  const grace = getSetting("past_due_grace_days");
  for (const s of all<SubRow>("SELECT * FROM subscriptions WHERE status IN ('active','trialing') AND current_period_end <= ?", now)) {
    if (s.cancel_at_period_end || s.source !== "purchase") { expire(s, s.cancel_at_period_end ? "canceled_by_member" : `${s.source}_ended`); continue; }
    tx(() => {
      const patch: Partial<SubRow> = { status: "past_due", updated_at: now };
      if (s.scheduled_plan_id) {
        Object.assign(patch, { plan_id: s.scheduled_plan_id, interval: s.scheduled_interval ?? s.interval, scheduled_plan_id: null, scheduled_interval: null, plan_version: getPlan(s.scheduled_plan_id)?.current_version ?? 0 });
        logSubEvent(s.id, "plan_changed", { toPlan: getPlan(s.scheduled_plan_id)?.label });
      }
      update("subscriptions", s.id, patch as Record<string, string | number | null>);
      logSubEvent(s.id, "renewal_due", { graceDays: grace });
    });
    invalidateEntitlements(s.user_id);
  }
  const cutoff = addDays(now, -grace);
  for (const s of all<SubRow>("SELECT * FROM subscriptions WHERE status = 'past_due' AND current_period_end <= ?", cutoff)) {
    expire(s, "renewal_not_paid");
  }
}

/** Applies a verified renewal payment to a subscription. Returns false if it should not be renewed. */
export function applyRenewal(sub: SubRow, paymentId: string, amount: number): boolean {
  if (["canceled", "refunded"].includes(sub.status) || sub.cancel_at_period_end) return false;
  const now = clock.iso();
  const base = sub.status === "expired" || !sub.current_period_end ? now : sub.current_period_end;
  const patch: Record<string, string | number | null> = {
    status: "active", current_period_start: base, current_period_end: addInterval(base, sub.interval), updated_at: now,
  };
  if (sub.scheduled_plan_id) {
    patch.plan_id = sub.scheduled_plan_id;
    patch.interval = sub.scheduled_interval ?? sub.interval;
    patch.current_period_end = addInterval(base, (patch.interval as Interval));
    patch.scheduled_plan_id = null; patch.scheduled_interval = null;
  }
  update("subscriptions", sub.id, patch);
  logSubEvent(sub.id, "renewed", { paymentId, amount: money(amount) });
  invalidateEntitlements(sub.user_id);
  return true;
}
