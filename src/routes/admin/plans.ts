import { all, insert, one, parseJson, run, update } from "../../db/index.ts";
import { addDays, clock } from "../../lib/clock.ts";
import { fmtDate, fmtDateTime, fromLocalInput, money, parseMoney, slugify, toLocalInput } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { newId, shortCode } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { invalidateEntitlements, type Mode } from "../../domain/entitlements.ts";
import {
  activeMemberCount, createPlan, duplicatePlan, getPlan, getPlanBySlug, listFeatures, listPlans, movePlan, planBenefits, planEntitlements,
  planVersions, recordVersion, setPlanStatus, updatePlan, type PlanInput,
} from "../../domain/plans.ts";
import { grantComplimentary } from "../../domain/subscriptions.ts";
import { findUserByEmail } from "../../domain/users.ts";
import { checkbox, csrf, field, pill, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { siteUrl } from "../../config.ts";
import { adminView, attempt } from "./kit.ts";

const planTabs = (active: string) => tabs([
  { href: "/admin/plans", label: "Plans", active: active === "plans" },
  { href: "/admin/plans/matrix", label: "Entitlement matrix", active: active === "matrix" },
  { href: "/admin/plans/features", label: "Features", active: active === "features" },
  { href: "/admin/plans/coupons", label: "Coupons", active: active === "coupons" },
  { href: "/admin/plans/invitations", label: "Invitations & gifts", active: active === "invitations" },
  { href: "/admin/plans/grants", label: "Grants", active: active === "grants" },
]);

function readPlan(ctx: Context): PlanInput {
  const label = ctx.str("label", 60);
  if (!label) throw new Error("A plan needs a label.");
  return {
    slug: slugify(ctx.str("slug", 60) || label), label, short_copy: ctx.str("short_copy", 200), long_copy: ctx.str("long_copy", 2000),
    monthly_price: parseMoney(ctx.str("monthly_price")), annual_price: parseMoney(ctx.str("annual_price")), currency: "INR",
    tax_behavior: ctx.str("tax_behavior") === "exclusive" ? "exclusive" : "inclusive", tax_rate_bps: Math.round(Number(ctx.str("tax_rate") || 18) * 100),
    badge: ctx.str("badge", 40), featured: ctx.bool("featured") ? 1 : 0,
    visibility: (["public", "private", "invite"].includes(ctx.str("visibility")) ? ctx.str("visibility") : "public") as PlanInput["visibility"],
    trial_days: Math.max(0, ctx.int("trial_days")), rank: Math.max(0, ctx.int("rank")),
    benefits: ctx.str("benefits", 4000).split("\n").map((b) => b.trim()).filter(Boolean),
  };
}

const modeSelect = (name: string, value: string) => html`<select name="${name}" aria-label="Access">${[["none", "Not included"], ["preview", "Preview"], ["full", "Included"]].map(([v, l]) => html`<option value="${v}" ${value === v ? raw("selected") : ""}>${l}</option>`)}</select>`;

export function registerAdminPlans(r: Router) {
  r.get("/admin/plans", requireCap("plans.read", "plans.write", "coupons.write"), (ctx) => {
    const plans = listPlans(true);
    const canWrite = ctx.user!.caps.has("plans.write");
    adminView(ctx, "plans", "Plans & Entitlements", html`${planTabs("plans")}
${table(["", "Plan", "Monthly / annual", "Visibility", "Status", "Members", "Version", "Actions"], plans.map((p, i) => [
      canWrite ? html`<span class="order-btns">${i > 0 ? postButton(ctx, `/admin/plans/${p.id}/move`, "↑", { className: "icon-btn", fields: { dir: "up" } }) : ""}${i < plans.length - 1 ? postButton(ctx, `/admin/plans/${p.id}/move`, "↓", { className: "icon-btn", fields: { dir: "down" } }) : ""}</span>` : "",
      html`<strong>${p.label}</strong>${p.featured ? pill("Featured", "info") : ""}<span class="hint">/${p.slug} · rank ${p.rank}</span>`, html`${money(p.monthly_price)}<span class="hint">${money(p.annual_price)} / yr</span>`,
      p.visibility, statusPill(p.status), activeMemberCount(p.id), `v${p.current_version}`,
      html`<span class="page-actions">${canWrite ? html`<a class="btn small" href="/admin/plans/${p.id}">Edit</a>${postButton(ctx, `/admin/plans/${p.id}/duplicate`, "Duplicate", { className: "btn small ghost" })}` : ""}
        ${ctx.user!.caps.has("members.impersonate") ? postButton(ctx, "/admin/preview", "Preview as", { className: "btn small ghost", fields: { plan: p.id } }) : ""}</span>`,
    ]))}`, { sub: "Plans are server-side configuration — create, change and preview tiers without a deployment.", actions: canWrite ? html`<a class="btn small primary" href="/admin/plans/new">New plan</a>` : null });
  });

  r.get("/admin/plans/matrix", requireCap("plans.read", "plans.write"), (ctx) => {
    const plans = listPlans();
    const features = listFeatures();
    const ents = Object.fromEntries(plans.map((p) => [p.id, planEntitlements(p.id)]));
    const canWrite = ctx.user!.caps.has("plans.write");
    adminView(ctx, "plans", "Entitlement matrix", html`${planTabs("matrix")}
<form method="post" action="/admin/plans/matrix">${csrf(ctx)}
<div class="table-wrap"><table class="data-table matrix-edit"><thead><tr><th>Feature</th>${plans.map((p) => html`<th>${p.label}</th>`)}</tr></thead><tbody>
${features.map((f) => html`<tr><th scope="row">${f.label}<span class="hint">${f.key}${f.kind === "quantity" ? " · limit per month" : ""}</span></th>${plans.map((p) => {
      const e = ents[p.id][f.key];
      return html`<td>${canWrite ? html`${modeSelect(`m:${p.id}:${f.key}`, e?.mode ?? "none")}${f.kind === "quantity" ? html`<input class="input limit" type="number" min="0" name="l:${p.id}:${f.key}" value="${e?.limit_value ?? ""}" placeholder="∞" aria-label="Monthly limit">` : ""}` : e ? `${e.mode}${e.limit_value !== null ? ` · ${e.limit_value}` : ""}` : "—"}</td>`;
    })}</tr>`)}
</tbody></table></div>
${canWrite ? html`<div class="form-grid spaced">${field({ label: "Change note (shown to members if notified)", name: "note", value: "Benefits updated." })}${field({ label: "Effective from", name: "effective_at", type: "datetime-local", value: toLocalInput(clock.iso()) })}</div>
${checkbox("notify", "Notify paying members of affected plans", false)}<div class="form-actions"><button class="btn primary" type="submit">Save matrix</button></div>` : ""}</form>`, { sub: "Which modules each plan unlocks. The API, pages and realtime server all enforce this." });
  });

  r.post("/admin/plans/matrix", requireCap("plans.write"), (ctx) => attempt(ctx, "/admin/plans/matrix", () => {
    const features = listFeatures();
    let changed = 0;
    for (const p of listPlans()) {
      const current = planEntitlements(p.id);
      const next = features.map((f) => {
        const mode = ctx.str(`m:${p.id}:${f.key}`) as Mode | "none";
        const lim = ctx.str(`l:${p.id}:${f.key}`);
        return { feature_key: f.key, mode: (["full", "preview"].includes(mode) ? mode : "none") as Mode | "none", limit_value: lim === "" ? null : Math.max(0, parseInt(lim, 10) || 0) };
      });
      const differs = next.some((n) => ((current[n.feature_key]?.mode ?? "none") as string) !== n.mode || (n.mode !== "none" && (current[n.feature_key]?.limit_value ?? null) !== n.limit_value));
      if (!differs) continue;
      changed++;
      updatePlan(p.id, { ...p, benefits: planBenefits(p) }, next, ctx.user!.id, { note: ctx.str("note", 300) || "Benefits updated.", effectiveAt: fromLocalInput(ctx.str("effective_at")) ?? clock.iso(), notifyMembers: ctx.bool("notify") });
    }
    return changed ? `Updated ${changed} plan(s). New versions recorded.` : "No changes.";
  }));

  r.get("/admin/plans/features", requireCap("plans.read", "plans.write"), (ctx) => {
    adminView(ctx, "plans", "Features", html`${planTabs("features")}
${table(["Key", "Label", "Kind", "Member page", "Description"], listFeatures().map((f) => [html`<code>${f.key}</code>`, f.label, f.kind, f.member_path ?? "—", f.description]))}
${ctx.user!.caps.has("plans.write") ? html`<form class="panel" method="post" action="/admin/plans/features">${csrf(ctx)}<h2>Add or update a feature</h2><div class="form-grid">
  ${field({ label: "Key", name: "key", required: true, pattern: "[a-z_]{2,30}", hint: "lowercase, e.g. salons" })}${field({ label: "Label", name: "label", required: true })}
  ${field({ label: "Kind", name: "kind", type: "select", options: [["module", "Module (on/off)"], ["quantity", "Quantity (monthly limit)"]] })}${field({ label: "Member page path", name: "member_path", placeholder: "/calendar" })}
  ${field({ label: "Description", name: "description", full: true })}</div><div class="form-actions"><button class="btn small primary" type="submit">Save feature</button></div></form>` : ""}`,
    { sub: "The catalog of entitlements plans can grant. New modules appear in member navigation automatically when they have a page." });
  });

  r.post("/admin/plans/features", requireCap("plans.write"), (ctx) => attempt(ctx, "/admin/plans/features", () => {
    const key = ctx.str("key", 30);
    if (!/^[a-z_]{2,30}$/.test(key)) throw new Error("Keys are 2–30 lowercase letters or underscores.");
    const path = ctx.str("member_path", 100);
    run(`INSERT INTO features (key, label, description, kind, member_path, sort_order) VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM features))
         ON CONFLICT(key) DO UPDATE SET label = excluded.label, description = excluded.description, kind = excluded.kind, member_path = excluded.member_path`,
      key, ctx.str("label", 60), ctx.str("description", 300), ctx.str("kind") === "quantity" ? "quantity" : "module", path.startsWith("/") ? path : null);
    audit(ctx.user!.id, "feature.saved", { type: "feature", id: key });
    invalidateEntitlements(null);
    return "Feature saved.";
  }));

  // ---- coupons ----
  r.get("/admin/plans/coupons", requireCap("coupons.write"), (ctx) => {
    const coupons = all<{ id: string; code: string; description: string; percent_off: number | null; amount_off: number | null; plan_ids: string; max_redemptions: number | null; redemptions: number; expires_at: string | null; active: number }>("SELECT * FROM coupons ORDER BY created_at DESC");
    const plans = listPlans();
    adminView(ctx, "plans", "Coupons", html`${planTabs("coupons")}
${table(["Code", "Offer", "Plans", "Used", "Expires", "Status", ""], coupons.map((c) => [html`<code>${c.code}</code><span class="hint">${c.description}</span>`, c.percent_off ? `${c.percent_off}% off` : money(c.amount_off ?? 0),
      parseJson<string[]>(c.plan_ids, []).map((id) => getPlan(id)?.label).join(", ") || "All", `${c.redemptions}${c.max_redemptions !== null ? ` / ${c.max_redemptions}` : ""}`, fmtDate(c.expires_at),
      c.active ? statusPill("active") : statusPill("archived", "inactive"), postButton(ctx, `/admin/plans/coupons/${c.id}/toggle`, c.active ? "Deactivate" : "Activate", { className: "btn small ghost" })]))}
<form class="panel" method="post" action="/admin/plans/coupons">${csrf(ctx)}<h2>New coupon</h2><div class="form-grid">
  ${field({ label: "Code", name: "code", required: true, value: `KUHU${shortCode(4)}` })}${field({ label: "Description", name: "description" })}
  ${field({ label: "Percent off", name: "percent_off", type: "number", min: 1, max: 100 })}${field({ label: "Or amount off (₹)", name: "amount_off" })}
  ${field({ label: "Max redemptions", name: "max_redemptions", type: "number", min: 1 })}${field({ label: "Expires", name: "expires_at", type: "datetime-local" })}
  <div class="field full"><span class="label">Limit to plans (none = all)</span><div class="chip-checks">${plans.map((p) => html`<label class="chip-check"><input type="checkbox" name="plan_ids" value="${p.id}"><span>${p.label}</span></label>`)}</div></div>
</div><div class="form-actions"><button class="btn small primary" type="submit">Create coupon</button></div></form>`, { sub: "Introductory offers and promotions. Applied to the first charge only." });
  });

  r.post("/admin/plans/coupons", requireCap("coupons.write"), (ctx) => attempt(ctx, "/admin/plans/coupons", () => {
    const code = ctx.str("code", 40).toUpperCase().replace(/[^A-Z0-9-]/g, "");
    const pct = ctx.intOrNull("percent_off"), amt = ctx.str("amount_off") ? parseMoney(ctx.str("amount_off")) : null;
    if (!code) throw new Error("A code is required.");
    if (!pct && !amt) throw new Error("Set a percent or amount off.");
    if (one("SELECT 1 FROM coupons WHERE code = ?", code)) throw new Error("That code already exists.");
    const id = newId("cpn");
    insert("coupons", { id, code, description: ctx.str("description", 200), percent_off: pct ? Math.min(100, pct) : null, amount_off: pct ? null : amt, plan_ids: JSON.stringify(ctx.arr("plan_ids")), max_redemptions: ctx.intOrNull("max_redemptions"), redemptions: 0, expires_at: fromLocalInput(ctx.str("expires_at")), active: 1, created_at: clock.iso() });
    audit(ctx.user!.id, "coupon.created", { type: "coupon", id }, { after: { code, pct, amt } });
    return `Coupon ${code} created.`;
  }));

  r.post("/admin/plans/coupons/:id/toggle", requireCap("coupons.write"), (ctx) => attempt(ctx, "/admin/plans/coupons", () => {
    run("UPDATE coupons SET active = 1 - active WHERE id = ?", ctx.params.id);
    audit(ctx.user!.id, "coupon.toggled", { type: "coupon", id: ctx.params.id });
  }));

  // ---- invitations & gifts ----
  r.get("/admin/plans/invitations", requireCap("coupons.write"), (ctx) => {
    const invs = all<{ id: string; code: string; kind: string; plan_id: string | null; email: string | null; duration_days: number | null; uses: number; max_uses: number; expires_at: string | null; redeemed_at: string | null; created_at: string }>("SELECT * FROM invitations ORDER BY created_at DESC LIMIT 200");
    const plans = listPlans();
    adminView(ctx, "plans", "Invitations & gifts", html`${planTabs("invitations")}
${table(["Code", "Kind", "Plan", "For", "Uses", "Expires", ""], invs.map((i) => [html`<code>${i.code}</code>`, i.kind === "gift" ? "Gift" : i.duration_days ? `Complimentary ${i.duration_days}d` : "Unlocks purchase",
      i.plan_id ? getPlan(i.plan_id)?.label ?? "—" : "—", i.email ?? "Anyone", `${i.uses} / ${i.max_uses}`, fmtDate(i.expires_at),
      html`<a href="${siteUrl(`/${i.kind === "gift" ? "gift" : "invite"}/${i.code}`)}" target="_blank" rel="noopener">Link</a> ${i.expires_at && i.expires_at < clock.iso() ? "" : postButton(ctx, `/admin/plans/invitations/${i.id}/revoke`, "Revoke", { className: "link-button", confirm: "Revoke this code?" })}`]))}
<form class="panel" method="post" action="/admin/plans/invitations">${csrf(ctx)}<h2>New invitation</h2><div class="form-grid">
  ${field({ label: "Plan", name: "plan_id", type: "select", options: plans.map((p) => [p.id, `${p.label} (${p.visibility})`] as [string, string]) })}
  ${field({ label: "Code", name: "code", value: `INVITE-${shortCode(6)}` })}
  ${field({ label: "Restrict to email (optional)", name: "email", type: "email" })}${field({ label: "Max uses", name: "max_uses", type: "number", value: 1, min: 1 })}
  ${field({ label: "Complimentary days (blank = invite to purchase)", name: "duration_days", type: "number", min: 1 })}${field({ label: "Expires in (days)", name: "expires_days", type: "number", value: 30, min: 1 })}
  ${field({ label: "Message", name: "message", type: "textarea", rows: 2, full: true })}
</div><div class="form-actions"><button class="btn small primary" type="submit">Create invitation</button></div></form>`, { sub: "Invitation-only access, complimentary invitations and purchased gift codes." });
  });

  r.post("/admin/plans/invitations", requireCap("coupons.write"), (ctx) => attempt(ctx, "/admin/plans/invitations", () => {
    const code = ctx.str("code", 40).toUpperCase().replace(/[^A-Z0-9-]/g, "") || `INVITE-${shortCode(6)}`;
    if (one("SELECT 1 FROM invitations WHERE code = ?", code)) throw new Error("That code already exists.");
    if (!getPlan(ctx.str("plan_id", 60))) throw new Error("Choose a plan.");
    const id = newId("inv");
    insert("invitations", { id, code, kind: "invite", plan_id: ctx.str("plan_id", 60), email: ctx.str("email", 200).toLowerCase() || null, duration_days: ctx.intOrNull("duration_days"), message: ctx.str("message", 500), max_uses: Math.max(1, ctx.int("max_uses", 1)), uses: 0, created_by: ctx.user!.id, expires_at: addDays(clock.iso(), Math.max(1, ctx.int("expires_days", 30))), created_at: clock.iso() });
    audit(ctx.user!.id, "invitation.created", { type: "invitation", id }, { after: { code } });
    return `Invitation ${code} created. Share /invite/${code}.`;
  }));

  r.post("/admin/plans/invitations/:id/revoke", requireCap("coupons.write"), (ctx) => attempt(ctx, "/admin/plans/invitations", () => {
    run("UPDATE invitations SET expires_at = ? WHERE id = ?", clock.iso(), ctx.params.id);
    audit(ctx.user!.id, "invitation.revoked", { type: "invitation", id: ctx.params.id });
    return "Code revoked.";
  }));

  // ---- grants ----
  r.get("/admin/plans/grants", requireCap("grants.write"), (ctx) => {
    const grants = all<{ id: string; email: string; feature_key: string; mode: string; limit_value: number | null; expires_at: string | null; reason: string; created_at: string }>("SELECT g.*, u.email FROM user_grants g JOIN users u ON u.id = g.user_id ORDER BY g.created_at DESC LIMIT 100");
    const comps = all<{ email: string; label: string; current_period_end: string; status: string; note: string }>("SELECT u.email, p.label, s.current_period_end, s.status, s.note FROM subscriptions s JOIN users u ON u.id = s.user_id JOIN plans p ON p.id = s.plan_id WHERE s.source = 'grant' ORDER BY s.created_at DESC LIMIT 100");
    const plans = listPlans(), features = listFeatures();
    adminView(ctx, "plans", "Grants", html`${planTabs("grants")}
<div class="split">
  <form class="panel" method="post" action="/admin/plans/grants/membership">${csrf(ctx)}<h2>Complimentary membership</h2><div class="form-grid">
    ${field({ label: "Member email", name: "email", type: "email", required: true, full: true })}${field({ label: "Plan", name: "plan_id", type: "select", options: plans.map((p) => [p.id, p.label] as [string, string]) })}
    ${field({ label: "Days", name: "days", type: "number", value: 30, min: 1, max: 3650 })}${field({ label: "Reason (audited)", name: "reason", required: true, full: true })}</div>
    <div class="form-actions"><button class="btn small primary" type="submit">Grant membership</button></div></form>
  <form class="panel" method="post" action="/admin/plans/grants/feature">${csrf(ctx)}<h2>Individual feature</h2><div class="form-grid">
    ${field({ label: "Member email", name: "email", type: "email", required: true, full: true })}${field({ label: "Feature", name: "feature_key", type: "select", options: features.map((f) => [f.key, f.label] as [string, string]) })}
    ${field({ label: "Access", name: "mode", type: "select", options: [["full", "Included"], ["preview", "Preview"]] })}${field({ label: "Monthly limit (optional)", name: "limit", type: "number", min: 0 })}
    ${field({ label: "Expires", name: "expires_at", type: "datetime-local" })}${field({ label: "Reason (audited)", name: "reason", required: true })}</div>
    <div class="form-actions"><button class="btn small primary" type="submit">Grant feature</button></div></form>
</div>
<section class="panel"><h2>Complimentary memberships</h2>${table(["Member", "Plan", "Until", "Status", "Note"], comps.map((c) => [c.email, c.label, fmtDate(c.current_period_end), statusPill(c.status), c.note]))}</section>
<section class="panel"><h2>Feature grants</h2>${table(["Member", "Feature", "Access", "Expires", "Reason", ""], grants.map((g) => [g.email, g.feature_key, `${g.mode}${g.limit_value !== null ? ` · ${g.limit_value}` : ""}`, fmtDate(g.expires_at), g.reason, postButton(ctx, `/admin/plans/grants/${g.id}/revoke`, "Revoke", { className: "btn small ghost" })]))}</section>`);
  });

  r.post("/admin/plans/grants/membership", requireCap("grants.write"), (ctx) => attempt(ctx, "/admin/plans/grants", () => {
    const user = findUserByEmail(ctx.str("email", 200));
    if (!user) throw new Error("No account with that email.");
    if (!ctx.str("reason")) throw new Error("A reason is required.");
    grantComplimentary(user.id, ctx.str("plan_id", 60), Math.min(3650, Math.max(1, ctx.int("days", 30))), ctx.user!.id, ctx.str("reason", 300));
    return `Granted to ${user.email}.`;
  }));

  r.post("/admin/plans/grants/feature", requireCap("grants.write"), (ctx) => attempt(ctx, "/admin/plans/grants", () => {
    const user = findUserByEmail(ctx.str("email", 200));
    if (!user) throw new Error("No account with that email.");
    const id = newId("grt");
    insert("user_grants", { id, user_id: user.id, feature_key: ctx.str("feature_key", 30), mode: ctx.str("mode") === "preview" ? "preview" : "full", limit_value: ctx.intOrNull("limit"), expires_at: fromLocalInput(ctx.str("expires_at")), reason: ctx.str("reason", 300), granted_by: ctx.user!.id, created_at: clock.iso() });
    audit(ctx.user!.id, "grant.feature", { type: "user", id: user.id }, { meta: { feature: ctx.str("feature_key"), reason: ctx.str("reason") } });
    invalidateEntitlements(user.id);
    return "Feature granted.";
  }));

  r.post("/admin/plans/grants/:id/revoke", requireCap("grants.write"), (ctx) => attempt(ctx, "/admin/plans/grants", () => {
    const g = one<{ user_id: string }>("SELECT user_id FROM user_grants WHERE id = ?", ctx.params.id);
    run("DELETE FROM user_grants WHERE id = ?", ctx.params.id);
    audit(ctx.user!.id, "grant.revoked", { type: "grant", id: ctx.params.id });
    if (g) invalidateEntitlements(g.user_id);
    return "Grant revoked.";
  }));

  // ---- plan editor ----
  r.get("/admin/plans/:id", requireCap("plans.write"), (ctx) => {
    const p = ctx.params.id === "new" ? null : getPlan(ctx.params.id);
    if (ctx.params.id !== "new" && !p) throw new HttpError(404, "Plan not found.");
    const ents = p ? planEntitlements(p.id) : {};
    const rooms = p ? all<{ name: string; slug: string }>("SELECT r.name, r.id AS slug FROM rooms r JOIN room_plan_access a ON a.room_id = r.id WHERE a.plan_id = ?", p.id) : [];
    const members = p ? activeMemberCount(p.id) : 0;
    adminView(ctx, "plans", p ? `Edit plan: ${p.label}` : "New plan", html`${planTabs("plans")}
<form class="form-shell wide" method="post" action="/admin/plans/${p?.id ?? "new"}">${csrf(ctx)}
  <fieldset><legend>Identity & copy</legend><div class="form-grid">
    ${field({ label: "Label", name: "label", value: p?.label, required: true })}${field({ label: "Identifier (slug)", name: "slug", value: p?.slug, hint: "Used in /checkout/slug" })}
    ${field({ label: "Short copy", name: "short_copy", value: p?.short_copy, full: true })}${field({ label: "Long copy", name: "long_copy", type: "textarea", rows: 3, value: p?.long_copy, full: true })}
    ${field({ label: "Benefits (one per line, shown on cards)", name: "benefits", type: "textarea", rows: 5, value: p ? planBenefits(p).join("\n") : "", full: true })}
    ${field({ label: "Badge", name: "badge", value: p?.badge, placeholder: "Most loved" })}${field({ label: "Tier rank (higher = upgrade)", name: "rank", type: "number", value: p?.rank ?? 1, min: 0 })}
  </div>${checkbox("featured", "Feature this plan", Boolean(p?.featured))}</fieldset>
  <fieldset><legend>Pricing</legend><div class="form-grid">
    ${field({ label: "Monthly price (₹)", name: "monthly_price", value: p ? p.monthly_price / 100 : "", required: true })}${field({ label: "Annual price (₹)", name: "annual_price", value: p ? p.annual_price / 100 : "", required: true })}
    ${field({ label: "Tax behaviour", name: "tax_behavior", type: "select", value: p?.tax_behavior ?? "inclusive", options: [["inclusive", "GST inclusive"], ["exclusive", "GST added at checkout"]] })}${field({ label: "GST rate (%)", name: "tax_rate", type: "number", value: p ? p.tax_rate_bps / 100 : 18, step: "0.01" })}
    ${field({ label: "Free trial (days)", name: "trial_days", type: "number", value: p?.trial_days ?? 0, min: 0 })}
    ${field({ label: "Visibility", name: "visibility", type: "select", value: p?.visibility ?? "public", options: [["public", "Public"], ["private", "Private (hidden, grants only)"], ["invite", "Invitation only"]] })}
  </div></fieldset>
  <fieldset><legend>Entitlements</legend><div class="table-wrap"><table class="data-table"><thead><tr><th>Feature</th><th>Access</th><th>Monthly limit</th></tr></thead><tbody>
    ${listFeatures().map((f) => html`<tr><td>${f.label}<span class="hint">${f.description}</span></td><td>${modeSelect(`m:${f.key}`, ents[f.key]?.mode ?? "none")}</td><td>${f.kind === "quantity" ? html`<input class="input limit" type="number" min="0" name="l:${f.key}" value="${ents[f.key]?.limit_value ?? ""}" placeholder="∞">` : html`<span class="hint">—</span>`}</td></tr>`)}
  </tbody></table></div>
  ${rooms.length ? html`<p class="hint">Rooms reserved for this plan: ${rooms.map((r) => r.name).join(", ")}. Manage room access in Community.</p>` : ""}</fieldset>
  ${p?.status === "published" ? html`<fieldset><legend>Change communication</legend><p class="hint">${members} active member(s) on this plan. Saving creates version v${p.current_version + 1}; existing subscriptions keep the version they bought.</p><div class="form-grid">
    ${field({ label: "Change note", name: "note", value: "", placeholder: "What's changing for members?" })}${field({ label: "Effective from", name: "effective_at", type: "datetime-local", value: toLocalInput(addDays(clock.iso(), 30)) })}</div>
    ${checkbox("notify", "Email and notify paying members about this change", false)}</fieldset>` : ""}
  <div class="form-actions">${p ? html`<button class="btn ghost" type="submit" formaction="/admin/plans/${p.id}/status" name="status" value="${p.status === "archived" ? "draft" : "archived"}">${p.status === "archived" ? "Restore" : "Archive"}</button>${p.status !== "published" ? html`<button class="btn ghost" type="submit" formaction="/admin/plans/${p.id}/status" name="status" value="published">Publish</button>` : ""}` : ""}<button class="btn primary" type="submit">Save plan</button></div>
</form>
${p ? html`<section class="panel"><h2>Versions</h2>${table(["Version", "Note", "Effective", "Recorded"], planVersions(p.id).map((v) => [`v${v.version}`, v.note, fmtDateTime(v.effective_at), fmtDateTime(v.created_at)]), { empty: "Published plans record a version on every change." })}</section>` : ""}`);
  });

  r.post("/admin/plans/:id/status", requireCap("plans.write"), (ctx) => attempt(ctx, `/admin/plans/${ctx.params.id}`, () => {
    const status = ctx.str("status");
    if (!["draft", "published", "archived"].includes(status)) throw new Error("Unknown status.");
    if (status === "archived" && activeMemberCount(ctx.params.id)) {
      setPlanStatus(ctx.params.id, "archived", ctx.user!.id);
      return "Archived. Existing members keep their benefits; the plan is no longer sold.";
    }
    setPlanStatus(ctx.params.id, status as "draft", ctx.user!.id);
    return `Plan ${status}.`;
  }));

  r.post("/admin/plans/:id/duplicate", requireCap("plans.write"), (ctx) => attempt(ctx, "/admin/plans", () => {
    const copy = duplicatePlan(ctx.params.id, ctx.user!.id);
    ctx.setFlash(`Created ${copy.label} as a private draft.`);
    ctx.redirect(`/admin/plans/${copy.id}`);
  }));

  r.post("/admin/plans/:id/move", requireCap("plans.write"), (ctx) => attempt(ctx, "/admin/plans", () => { movePlan(ctx.params.id, ctx.str("dir") === "up" ? "up" : "down", ctx.user!.id); }));

  r.post("/admin/plans/:id", requireCap("plans.write"), (ctx) => attempt(ctx, `/admin/plans/${ctx.params.id}`, () => {
    const input = readPlan(ctx);
    const clash = getPlanBySlug(input.slug);
    if (clash && clash.id !== ctx.params.id) throw new Error("Another plan uses that identifier.");
    const ents = listFeatures().map((f) => {
      const mode = ctx.str(`m:${f.key}`);
      const lim = ctx.str(`l:${f.key}`);
      return { feature_key: f.key, mode: (["full", "preview"].includes(mode) ? mode : "none") as Mode | "none", limit_value: lim === "" ? null : Math.max(0, parseInt(lim, 10) || 0) };
    });
    if (ctx.params.id === "new") {
      const p = createPlan(input, ctx.user!.id);
      for (const e of ents) if (e.mode !== "none") insert("plan_entitlements", { plan_id: p.id, ...e });
      ctx.setFlash(`${p.label} created as a draft. Publish it when ready.`);
      return ctx.redirect(`/admin/plans/${p.id}`);
    }
    updatePlan(ctx.params.id, input, ents, ctx.user!.id, { note: ctx.str("note", 300) || "Plan updated", effectiveAt: fromLocalInput(ctx.str("effective_at")) ?? clock.iso(), notifyMembers: ctx.bool("notify") });
    return "Plan saved.";
  }));

  void update; void recordVersion;
}
