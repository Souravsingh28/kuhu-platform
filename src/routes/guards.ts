import { all } from "../db/index.ts";
import { HttpError, type Context, type Handler } from "../lib/http.ts";
import { html } from "../lib/html.ts";
import { money } from "../lib/format.ts";
import { getEntitlements, hasAnyAccess, hasFeature, previewEntitlements, type Entitlements } from "../domain/entitlements.ts";
import { SENSITIVE_CAPS, type Capability } from "../domain/permissions.ts";
import { getSetting, staffMfaRequired } from "../domain/settings.ts";
import { memberPage, publicPage } from "../views/layout.ts";
import { hero } from "../views/ui.ts";

/** Entitlements for the current request (preview-as-plan for authorised staff). */
export function ent(ctx: Context): Entitlements {
  if (ctx.state.ent) return ctx.state.ent as Entitlements;
  const previewPlan = ctx.cookies.kuhu_preview_plan;
  const e = previewPlan && ctx.user?.caps.has("members.impersonate") ? previewEntitlements(previewPlan) : getEntitlements(ctx.user?.id);
  ctx.state.ent = e;
  return e;
}

export const requireUser: Handler = (ctx) => {
  if (ctx.user) return;
  if (ctx.isJson) throw new HttpError(401, "Sign in required.");
  ctx.redirect(`${ctx.app === "erp" ? "/login" : "/enter"}?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
};

export const requireVerified: Handler = (ctx) => {
  requireUser(ctx);
  if (ctx.sent || ctx.user!.emailVerified) return;
  ctx.setFlash("Please verify your email address to continue.", "info");
  ctx.redirect(`/verify-email?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
};

/** Members finish onboarding before entering private spaces. Staff without a plan are exempt. */
export const requireOnboarded: Handler = (ctx) => {
  requireUser(ctx);
  if (ctx.sent) return;
  if (!ctx.user!.onboarded && ent(ctx).membership && !ent(ctx).preview) ctx.redirect("/onboarding");
};

export function requireFeature(key: string, opts: { allowPreview?: boolean } = {}): Handler {
  return (ctx) => {
    requireOnboarded(ctx);
    if (ctx.sent) return;
    const e = ent(ctx);
    const ok = opts.allowPreview ? hasAnyAccess(e, key) : hasFeature(e, key);
    if (ok) return;
    if (ctx.isJson) throw new HttpError(403, "Your membership does not include this feature.");
    renderLocked(ctx, key);
  };
}

export function renderLocked(ctx: Context, featureKey: string, reason?: string) {
  const e = ent(ctx);
  const feature = all<{ label: string; description: string }>("SELECT label, description FROM features WHERE key = ?", featureKey)[0];
  const plans = all<{ slug: string; label: string; monthly_price: number; short_copy: string }>(
    `SELECT p.slug, p.label, p.monthly_price, p.short_copy FROM plans p JOIN plan_entitlements pe ON pe.plan_id = p.id
      WHERE pe.feature_key = ? AND pe.mode = 'full' AND p.status = 'published' AND p.visibility = 'public' ORDER BY p.rank`, featureKey,
  );
  const body = html`${hero("Members", feature?.label ?? "Reserved", reason ?? (e.suspended ? "Your community access is currently suspended. You can appeal from Appeals." : `${feature?.description ?? "This space"} is not part of your current membership.`))}
  <section class="section-tight container">
    ${plans.length && !e.suspended ? html`<h2 class="section-title">Included with</h2><div class="cards-grid">${plans.map((p) => html`<article class="card" data-reveal><div class="card-content"><h3>${p.label}</h3><p>${p.short_copy}</p><div class="card-meta"><span>from ${money(p.monthly_price)} / month</span></div><div class="card-actions"><a class="btn small primary" href="/checkout/${p.slug}">${e.membership ? "Change to" : "Join"} ${p.label}</a></div></div></article>`)}</div>` : ""}
    ${e.suspended ? html`<div class="hero-actions"><a class="btn" href="/appeals">View appeals</a></div>` : ""}
  </section>`;
  ctx.html(ctx.user ? memberPage(ctx, e, { title: feature?.label ?? "Reserved", active: featureKey }, body) : publicPage(ctx, { title: "Members only" }, body), 403);
}

function mfaGate(ctx: Context): boolean {
  const u = ctx.user!;
  const required = staffMfaRequired();
  if (!required && !u.mfaEnabled) return true;
  if (!u.mfaEnabled) {
    if (ctx.isJson) throw new HttpError(403, "Staff MFA enrollment required.");
    ctx.setFlash("Set up two-step verification before entering the command center.", "info");
    ctx.redirect(ctx.app === "erp" ? "/security?setup=1" : "/account/security#mfa");
    return false;
  }
  if (!ctx.session?.mfaVerified) {
    if (ctx.isJson) throw new HttpError(403, "MFA verification required.");
    ctx.redirect(`/mfa?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
    return false;
  }
  return true;
}

export const requireStaff: Handler = (ctx) => {
  requireUser(ctx);
  if (ctx.sent) return;
  if (!ctx.user!.isStaff) throw new HttpError(403, "The command center is for KUHU staff.");
  mfaGate(ctx);
};

/** Any of the listed capabilities. Sensitive capabilities always require an MFA-verified session. */
export function requireCap(...caps: Capability[]): Handler {
  return (ctx) => {
    requireStaff(ctx);
    if (ctx.sent) return;
    const held = caps.filter((c) => ctx.user!.caps.has(c));
    if (!held.length) throw new HttpError(403, "Your role does not include this permission.");
    const sensitive = held.every((c) => SENSITIVE_CAPS.has(c));
    if (sensitive && (ctx.user!.mfaEnabled || staffMfaRequired()) && !ctx.session?.mfaVerified) mfaGate(ctx);
  };
}

export const can = (ctx: Context, cap: Capability) => Boolean(ctx.user?.caps.has(cap));
