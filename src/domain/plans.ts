import { all, insert, one, parseJson, run, tx, update } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { invalidateEntitlements, type Mode } from "./entitlements.ts";
import { notify, sendEmail } from "./notify.ts";

export interface PlanRow {
  id: string; slug: string; label: string; short_copy: string; long_copy: string;
  monthly_price: number; annual_price: number; currency: string; tax_behavior: "inclusive" | "exclusive"; tax_rate_bps: number;
  benefits: string; badge: string; featured: number; visibility: "public" | "private" | "invite";
  status: "draft" | "published" | "archived"; trial_days: number; rank: number; sort_order: number; current_version: number;
  created_at: string; updated_at: string;
}
export interface FeatureRow { key: string; label: string; description: string; kind: "module" | "quantity"; member_path: string | null; sort_order: number }
export interface EntitlementRow { plan_id: string; feature_key: string; mode: Mode; limit_value: number | null }

export const getPlan = (id: string) => one<PlanRow>("SELECT * FROM plans WHERE id = ?", id);
export const getPlanBySlug = (slug: string) => one<PlanRow>("SELECT * FROM plans WHERE slug = ?", slug);
export const listPlans = (includeArchived = false) =>
  all<PlanRow>(`SELECT * FROM plans ${includeArchived ? "" : "WHERE status != 'archived'"} ORDER BY sort_order, rank`);
export const publicPlans = () =>
  all<PlanRow>("SELECT * FROM plans WHERE status = 'published' AND visibility = 'public' ORDER BY sort_order, rank");
export const listFeatures = () => all<FeatureRow>("SELECT * FROM features ORDER BY sort_order, key");
export const planBenefits = (p: PlanRow) => parseJson<string[]>(p.benefits, []);

export function planEntitlements(planId: string): Record<string, EntitlementRow> {
  return Object.fromEntries(all<EntitlementRow>("SELECT * FROM plan_entitlements WHERE plan_id = ?", planId).map((e) => [e.feature_key, e]));
}

export const priceFor = (p: PlanRow, interval: "month" | "year") => (interval === "year" ? p.annual_price : p.monthly_price);

/** Applies the plan's tax behaviour to a charge amount (minor units). */
export function taxBreakdown(amount: number, rateBps: number, behavior: "inclusive" | "exclusive") {
  if (amount <= 0) return { net: 0, tax: 0, total: 0 };
  if (behavior === "exclusive") {
    const tax = Math.round((amount * rateBps) / 10_000);
    return { net: amount, tax, total: amount + tax };
  }
  const tax = Math.round((amount * rateBps) / (10_000 + rateBps));
  return { net: amount - tax, tax, total: amount };
}

function snapshot(planId: string) {
  return { plan: getPlan(planId), entitlements: Object.values(planEntitlements(planId)) };
}

/** Records a new immutable plan version; existing subscriptions keep the version they bought. */
export function recordVersion(planId: string, actorId: string | null, note: string, effectiveAt: string) {
  const plan = getPlan(planId)!;
  const version = plan.current_version + 1;
  insert("plan_versions", {
    id: newId("plv"), plan_id: planId, version, snapshot: JSON.stringify(snapshot(planId)), note,
    effective_at: effectiveAt, created_by: actorId, created_at: clock.iso(),
  });
  run("UPDATE plans SET current_version = ? WHERE id = ?", version, planId);
  return version;
}

export type PlanInput = Pick<PlanRow,
  "slug" | "label" | "short_copy" | "long_copy" | "monthly_price" | "annual_price" | "currency" | "tax_behavior" | "tax_rate_bps" |
  "badge" | "featured" | "visibility" | "trial_days" | "rank"> & { benefits: string[] };

export function createPlan(input: PlanInput, actorId: string | null): PlanRow {
  const now = clock.iso();
  const id = newId("pln");
  const sort = (one<{ m: number }>("SELECT COALESCE(MAX(sort_order), 0) AS m FROM plans")?.m ?? 0) + 1;
  tx(() => {
    insert("plans", { id, ...input, benefits: JSON.stringify(input.benefits), status: "draft", sort_order: sort, current_version: 0, created_at: now, updated_at: now });
    audit(actorId, "plan.created", { type: "plan", id }, { after: input });
  });
  return getPlan(id)!;
}

export function updatePlan(
  planId: string, input: PlanInput, ents: { feature_key: string; mode: Mode | "none"; limit_value: number | null }[],
  actorId: string | null, opts: { note: string; effectiveAt: string; notifyMembers: boolean },
) {
  const before = snapshot(planId);
  tx(() => {
    update("plans", planId, { ...input, benefits: JSON.stringify(input.benefits), updated_at: clock.iso() });
    run("DELETE FROM plan_entitlements WHERE plan_id = ?", planId);
    for (const e of ents) {
      if (e.mode === "none") continue;
      insert("plan_entitlements", { plan_id: planId, feature_key: e.feature_key, mode: e.mode, limit_value: e.limit_value });
    }
    const plan = getPlan(planId)!;
    if (plan.status === "published") recordVersion(planId, actorId, opts.note || "Plan updated", opts.effectiveAt);
    audit(actorId, "plan.updated", { type: "plan", id: planId }, { before, after: snapshot(planId), meta: { note: opts.note, effectiveAt: opts.effectiveAt } });
  });
  invalidateEntitlements(null);
  if (opts.notifyMembers) communicatePlanChange(planId, opts.note, opts.effectiveAt);
}

/** "Changes affecting paying members require clear effective date and communication." */
export function communicatePlanChange(planId: string, note: string, effectiveAt: string) {
  const plan = getPlan(planId)!;
  const members = all<{ user_id: string; email: string }>(
    `SELECT DISTINCT s.user_id, u.email FROM subscriptions s JOIN users u ON u.id = s.user_id
      WHERE s.plan_id = ? AND s.status IN ('active','trialing','past_due') AND u.status = 'active'`, planId,
  );
  const when = new Date(effectiveAt).toLocaleDateString("en-IN", { dateStyle: "long", timeZone: "Asia/Kolkata" });
  for (const m of members) {
    notify(m.user_id, { type: "plan_change", title: `Update to your ${plan.label} membership`, body: `${note} Effective ${when}.`, link: "/account/membership" });
    sendEmail(m.email, `An update to your KUHU ${plan.label} membership`, `Dear member,\n\n${note}\n\nThis change is effective from ${when}. Your current billing period is unaffected, and you can review or change your membership at any time from My KUHU → Membership.`, "plan_change");
  }
  return members.length;
}

export function setPlanStatus(planId: string, status: PlanRow["status"], actorId: string | null) {
  const plan = getPlan(planId)!;
  tx(() => {
    update("plans", planId, { status, updated_at: clock.iso() });
    if (status === "published" && plan.current_version === 0) recordVersion(planId, actorId, "Initial publication", clock.iso());
    audit(actorId, `plan.${status}`, { type: "plan", id: planId }, { before: { status: plan.status }, after: { status } });
  });
  invalidateEntitlements(null);
}

export function duplicatePlan(planId: string, actorId: string | null): PlanRow {
  const p = getPlan(planId)!;
  let slug = `${p.slug}-copy`;
  for (let i = 2; getPlanBySlug(slug); i++) slug = `${p.slug}-copy-${i}`;
  const copy = createPlan({
    slug, label: `${p.label} (copy)`, short_copy: p.short_copy, long_copy: p.long_copy, monthly_price: p.monthly_price,
    annual_price: p.annual_price, currency: p.currency, tax_behavior: p.tax_behavior, tax_rate_bps: p.tax_rate_bps,
    badge: p.badge, featured: 0, visibility: "private", trial_days: p.trial_days, rank: p.rank, benefits: planBenefits(p),
  }, actorId);
  for (const e of Object.values(planEntitlements(planId))) insert("plan_entitlements", { ...e, plan_id: copy.id });
  for (const r of all<{ room_id: string }>("SELECT room_id FROM room_plan_access WHERE plan_id = ?", planId)) insert("room_plan_access", { room_id: r.room_id, plan_id: copy.id });
  for (const c of all<{ circle_id: string }>("SELECT circle_id FROM circle_plan_access WHERE plan_id = ?", planId)) insert("circle_plan_access", { circle_id: c.circle_id, plan_id: copy.id });
  audit(actorId, "plan.duplicated", { type: "plan", id: copy.id }, { meta: { from: planId } });
  return copy;
}

export function movePlan(planId: string, direction: "up" | "down", actorId: string | null) {
  const plans = listPlans(true);
  const i = plans.findIndex((p) => p.id === planId);
  const j = direction === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= plans.length) return;
  tx(() => {
    plans.forEach((p, idx) => update("plans", p.id, { sort_order: idx === i ? j : idx === j ? i : idx }));
    audit(actorId, "plan.reordered", { type: "plan", id: planId }, { meta: { direction } });
  });
}

export function planVersions(planId: string) {
  return all<{ id: string; version: number; note: string; effective_at: string; created_by: string | null; created_at: string }>(
    "SELECT id, version, note, effective_at, created_by, created_at FROM plan_versions WHERE plan_id = ? ORDER BY version DESC", planId,
  );
}

export const activeMemberCount = (planId: string) =>
  one<{ n: number }>("SELECT COUNT(DISTINCT user_id) AS n FROM subscriptions WHERE plan_id = ? AND status IN ('active','trialing','past_due')", planId)?.n ?? 0;
