import { all, one } from "../db/index.ts";
import { bus } from "../lib/bus.ts";
import { addDays, clock } from "../lib/clock.ts";
import { getSetting } from "./settings.ts";

/**
 * Server-side entitlement resolution. The frontend never decides access: every page, API
 * call, websocket action and private media request asks this module. Default deny.
 */
export type Mode = "full" | "preview";
export interface FeatureGrant { mode: Mode; limit: number | null }

export interface MembershipInfo {
  subscriptionId: string;
  planId: string;
  planSlug: string;
  planLabel: string;
  status: string;
  interval: string;
  source: string;
  accessThrough: string | null;
  cancelAtPeriodEnd: boolean;
  scheduledPlanId: string | null;
}

export interface Entitlements {
  userId: string | null;
  planIds: string[];
  membership: MembershipInfo | null;
  features: Record<string, FeatureGrant>;
  suspended: boolean;
  preview: boolean;
}

export const COMMUNITY_FEATURES = ["feed", "chat", "circles", "lounges", "directory", "salons"];

export const GUEST: Entitlements = Object.freeze({ userId: null, planIds: [], membership: null, features: {}, suspended: false, preview: false }) as Entitlements;

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; ent: Entitlements }>();

function merge(features: Record<string, FeatureGrant>, key: string, mode: Mode, limit: number | null) {
  const prev = features[key];
  if (!prev) { features[key] = { mode, limit }; return; }
  features[key] = {
    mode: prev.mode === "full" || mode === "full" ? "full" : "preview",
    limit: prev.limit === null || limit === null ? null : Math.max(prev.limit, limit),
  };
}

interface EntitledSub {
  id: string; plan_id: string; status: string; interval: string; source: string; current_period_end: string;
  cancel_at_period_end: number; scheduled_plan_id: string | null; slug: string; label: string; rank: number;
}

/** Subscriptions that currently confer access, best plan first. */
export function entitledSubscriptions(userId: string): EntitledSub[] {
  const now = clock.iso();
  const graceCutoff = addDays(now, -getSetting("past_due_grace_days"));
  return all<EntitledSub>(
    `SELECT s.id, s.plan_id, s.status, s.interval, s.source, s.current_period_end, s.cancel_at_period_end, s.scheduled_plan_id,
            p.slug, p.label, p.rank
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.user_id = ?
        AND ((s.status IN ('active','trialing') AND s.current_period_end > ?)
          OR (s.status = 'past_due' AND s.current_period_end > ?))
      ORDER BY p.rank DESC, s.current_period_end DESC`,
    userId, now, graceCutoff,
  );
}

function compute(userId: string): Entitlements {
  const subs = entitledSubscriptions(userId);
  const features: Record<string, FeatureGrant> = {};
  for (const s of subs) {
    for (const e of all<{ feature_key: string; mode: Mode; limit_value: number | null }>(
      "SELECT feature_key, mode, limit_value FROM plan_entitlements WHERE plan_id = ?", s.plan_id,
    )) merge(features, e.feature_key, e.mode, e.limit_value);
  }
  for (const g of all<{ feature_key: string; mode: Mode; limit_value: number | null }>(
    "SELECT feature_key, mode, limit_value FROM user_grants WHERE user_id = ? AND (expires_at IS NULL OR expires_at > ?)", userId, clock.iso(),
  )) merge(features, g.feature_key, g.mode, g.limit_value);

  const suspended = Boolean(one(
    "SELECT 1 FROM sanctions WHERE user_id = ? AND type IN ('suspension','ban') AND scope = 'global' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
    userId, clock.iso(),
  ));
  if (suspended) for (const k of COMMUNITY_FEATURES) delete features[k];

  const top = subs[0];
  return {
    userId,
    planIds: subs.map((s) => s.plan_id),
    membership: top ? {
      subscriptionId: top.id, planId: top.plan_id, planSlug: top.slug, planLabel: top.label, status: top.status,
      interval: top.interval, source: top.source, accessThrough: top.current_period_end,
      cancelAtPeriodEnd: Boolean(top.cancel_at_period_end), scheduledPlanId: top.scheduled_plan_id,
    } : null,
    features,
    suspended,
    preview: false,
  };
}

export function getEntitlements(userId: string | null | undefined): Entitlements {
  if (!userId) return GUEST;
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.ent;
  const ent = compute(userId);
  cache.set(userId, { at: Date.now(), ent });
  return ent;
}

/** Called on payment, membership, role, grant or sanction changes. null = everyone (plan edits). */
export function invalidateEntitlements(userId: string | null) {
  if (userId) cache.delete(userId); else cache.clear();
  bus.emitEvent("entitlements:changed", userId);
}

export const hasFeature = (ent: Entitlements, key: string) => ent.features[key]?.mode === "full";
export const hasAnyAccess = (ent: Entitlements, key: string) => Boolean(ent.features[key]);
export const featureLimit = (ent: Entitlements, key: string) => ent.features[key]?.limit ?? null;
export const isMember = (ent: Entitlements) => ent.membership !== null;

/** Read-only entitlements for "preview as plan" in the command center. */
export function previewEntitlements(planId: string): Entitlements {
  const plan = one<{ id: string; slug: string; label: string }>("SELECT id, slug, label FROM plans WHERE id = ?", planId);
  const features: Record<string, FeatureGrant> = {};
  for (const e of all<{ feature_key: string; mode: Mode; limit_value: number | null }>(
    "SELECT feature_key, mode, limit_value FROM plan_entitlements WHERE plan_id = ?", planId,
  )) merge(features, e.feature_key, e.mode, e.limit_value);
  return {
    userId: null, planIds: plan ? [plan.id] : [], features, suspended: false, preview: true,
    membership: plan ? {
      subscriptionId: "preview", planId: plan.id, planSlug: plan.slug, planLabel: plan.label, status: "active", interval: "month",
      source: "preview", accessThrough: addDays(clock.iso(), 30), cancelAtPeriodEnd: false, scheduledPlanId: null,
    } : null,
  };
}
