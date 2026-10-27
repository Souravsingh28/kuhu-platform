import { all, scalar } from "../../db/index.ts";
import { addDays, clock } from "../../lib/clock.ts";
import { fmtDate, fmtDateTime, money } from "../../lib/format.ts";
import type { Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { audit } from "../../domain/audit.ts";
import { siteUrl } from "../../config.ts";
import { issuePreview } from "../../domain/preview.ts";
import { getPlan } from "../../domain/plans.ts";
import { stat, table } from "../../views/ui.ts";
import { requireCap, requireStaff } from "../guards.ts";
import { adminView, page, PAGE_SIZE } from "./kit.ts";
import { registerAdminSite } from "./site.ts";
import { registerAdminPlans } from "./plans.ts";
import { registerAdminMembers } from "./members.ts";
import { registerAdminCommunity } from "./community.ts";
import { registerAdminModeration } from "./moderation.ts";
import { registerAdminContent } from "./content.ts";
import { registerAdminMedia } from "./media.ts";
import { registerAdminHr } from "./hr.ts";
import { registerAdminEvents } from "./events.ts";
import { registerAdminCommerce } from "./commerce.ts";
import { registerAdminFinance } from "./finance.ts";
import { registerAdminEngagement } from "./engagement.ts";
import { registerAdminSettings } from "./settings.ts";

export function kpis() {
  const now = clock.iso();
  const d30 = addDays(now, -30);
  const active = all<{ user_id: string; source: string; interval: string; monthly_price: number; annual_price: number; label: string }>(
    `SELECT s.user_id, s.source, s.interval, p.monthly_price, p.annual_price, p.label FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.status IN ('active','trialing','past_due') AND s.current_period_end > ?`, addDays(now, -3),
  );
  const paying = active.filter((s) => s.source === "purchase");
  const mrr = paying.reduce((sum, s) => sum + (s.interval === "year" ? Math.round(s.annual_price / 12) : s.monthly_price), 0);
  const members = new Set(active.map((s) => s.user_id)).size;
  const churned = scalar<number>("SELECT COUNT(DISTINCT s.user_id) FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id WHERE e.type IN ('expired','terminated','refunded') AND e.created_at > ?", d30) ?? 0;
  const registered = scalar<number>("SELECT COUNT(*) FROM users u WHERE u.status != 'erased' AND NOT EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id)") ?? 0;
  const converted = scalar<number>("SELECT COUNT(DISTINCT user_id) FROM subscriptions WHERE source = 'purchase' AND status != 'pending'") ?? 0;
  const revenue30 = scalar<number>("SELECT COALESCE(SUM(amount), 0) FROM ledger_entries WHERE created_at > ?", d30) ?? 0;
  const renewals30 = scalar<number>("SELECT COUNT(*) FROM subscription_events WHERE type = 'renewed' AND created_at > ?", d30) ?? 0;
  const byPlan = new Map<string, number>();
  for (const s of active) byPlan.set(s.label, (byPlan.get(s.label) ?? 0) + 1);
  return {
    members, mrr, arr: mrr * 12, churnRate: members + churned ? churned / (members + churned) : 0, churned,
    conversion: registered ? converted / registered : 0, revenue30, renewals30, byPlan: [...byPlan.entries()],
    signups30: scalar<number>("SELECT COUNT(*) FROM users WHERE created_at > ?", d30) ?? 0,
    openReports: scalar<number>("SELECT COUNT(*) FROM reports WHERE status = 'open'") ?? 0,
    openAppeals: scalar<number>("SELECT COUNT(*) FROM appeals WHERE status = 'open'") ?? 0,
    pastDue: scalar<number>("SELECT COUNT(*) FROM subscriptions WHERE status = 'past_due'") ?? 0,
    pendingRefunds: scalar<number>("SELECT COUNT(*) FROM refunds WHERE status = 'requested'") ?? 0,
    openTickets: scalar<number>("SELECT COUNT(*) FROM support_tickets WHERE status IN ('open','in_progress')") ?? 0,
  };
}

export function registerAdmin(r: Router) {
  r.get("/admin", requireStaff, (ctx) => {
    if (!ctx.user!.caps.has("overview.read")) {
      const first = ["/admin/moderation", "/admin/support", "/admin/commerce", "/admin/content", "/admin/events"].find((p, i) => ctx.user!.caps.has(["moderation.review", "support.read", "partner.own", "content.write", "events.checkin"][i]));
      if (first) return ctx.redirect(first);
      return adminView(ctx, "overview", "Welcome", html`<div class="erp-empty-hero"><h1>No modules assigned yet</h1><p>Your account has a staff role without any ERP modules. Ask a Super Admin to grant permissions in Settings → Roles & permissions.</p></div>`);
    }
    const k = kpis();
    const days = Array.from({ length: 14 }, (_, i) => addDays(clock.iso(), i - 13).slice(0, 10));
    const rev = new Map(all<{ d: string; s: number }>("SELECT substr(created_at, 1, 10) AS d, SUM(amount) AS s FROM ledger_entries WHERE created_at > ? GROUP BY d", addDays(clock.iso(), -14)).map((x) => [x.d, x.s]));
    const maxRev = Math.max(1, ...days.map((d) => rev.get(d) ?? 0));
    const top = all<{ title: string; slug: string; views: number; visibility: string }>("SELECT title, slug, views, visibility FROM articles WHERE status = 'published' ORDER BY views DESC LIMIT 5");
    const upcoming = all<{ title: string; starts_at: string; capacity: number | null; id: string; booked: number }>("SELECT e.id, e.title, e.starts_at, e.capacity, (SELECT COALESCE(SUM(1 + guests), 0) FROM bookings b WHERE b.event_id = e.id AND b.status = 'confirmed') AS booked FROM events e WHERE status = 'published' AND starts_at > ? ORDER BY starts_at LIMIT 5", clock.iso());
    const lowStock = all<{ name: string; vname: string; stock: number }>("SELECT p.name, v.name AS vname, v.stock FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.stock IS NOT NULL AND v.stock <= 3 AND v.active = 1 AND p.status = 'active'");
    const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
    adminView(ctx, "overview", "Overview", html`
<div class="stat-grid four">
  ${stat(k.members, "active members", { count: true })}${stat(money(k.mrr), "monthly recurring revenue")}${stat(money(k.arr), "annual run-rate")}${stat(money(k.revenue30), "net revenue · 30 days")}
  ${stat(pct(k.churnRate), "churn · 30 days", { hint: `${k.churned} members left` })}${stat(pct(k.conversion), "account → paid conversion")}${stat(k.renewals30, "paid renewals · 30 days", { count: true })}${stat(k.signups30, "new accounts · 30 days", { count: true })}
</div>
<div class="dash-grid">
  <section class="panel"><div class="panel-head"><h2>Revenue, last 14 days</h2><a class="text-link" href="/admin/finance">Finance →</a></div>
    ${maxRev <= 1 ? html`<div class="erp-chart-empty">No revenue recorded in the last 14 days yet.</div>` : ""}<div class="bar-chart" role="img" aria-label="Daily net revenue for the last 14 days" ${maxRev <= 1 ? raw("hidden") : ""}>${days.map((d) => { const v = rev.get(d) ?? 0; return html`<div class="bar" style="--h:${Math.round((Math.max(0, v) / maxRev) * 100)}%" title="${fmtDate(d)}: ${money(v)}"><span class="sr-only">${fmtDate(d)} ${money(v)}</span></div>`; })}</div>
    <div class="bar-axis"><span>${fmtDate(days[0])}</span><span>Today</span></div></section>
  <section class="panel"><div class="panel-head"><h2>Needs attention</h2></div><div class="list">
    <a class="list-item" href="/admin/moderation"><span>Open reports</span><span class="badge">${k.openReports}</span></a>
    <a class="list-item" href="/admin/moderation/appeals"><span>Appeals to review</span><span class="badge">${k.openAppeals}</span></a>
    <a class="list-item" href="/admin/finance/refunds"><span>Refunds awaiting approval</span><span class="badge">${k.pendingRefunds}</span></a>
    <a class="list-item" href="/admin/members?status=past_due"><span>Renewals past due</span><span class="badge">${k.pastDue}</span></a>
    <a class="list-item" href="/admin/support"><span>Open support tickets</span><span class="badge">${k.openTickets}</span></a>
  </div></section>
  <section class="panel"><div class="panel-head"><h2>Members by plan</h2><a class="text-link" href="/admin/plans">Plans →</a></div>
    ${k.byPlan.length ? html`<div class="hbars">${k.byPlan.map(([label, n]) => html`<div class="hbar"><span>${label}</span><div><i style="--w:${Math.round((n / Math.max(1, k.members)) * 100)}%"></i></div><strong>${n}</strong></div>`)}</div>` : html`<p>No members yet.</p>`}</section>
  <section class="panel"><div class="panel-head"><h2>Content performance</h2><a class="text-link" href="/admin/content">Content →</a></div>
    ${table(["Piece", "Views"], top.map((a) => [html`<a href="${siteUrl(`/journal/${a.slug}`)}" target="_blank" rel="noopener">${a.title}</a> <span class="hint inline">${a.visibility}</span>`, a.views]))}</section>
  <section class="panel"><div class="panel-head"><h2>Upcoming events</h2><a class="text-link" href="/admin/events">Events →</a></div>
    ${table(["Event", "When", "Booked"], upcoming.map((e) => [html`<a href="/admin/events/${e.id}">${e.title}</a>`, fmtDateTime(e.starts_at), e.capacity ? `${e.booked} / ${e.capacity}` : String(e.booked)]))}</section>
  ${lowStock.length ? html`<section class="panel"><div class="panel-head"><h2>Low stock</h2><a class="text-link" href="/admin/commerce">Commerce →</a></div>${table(["Product", "Option", "Left"], lowStock.map((s) => [s.name, s.vname, s.stock]))}</section>` : ""}
</div>`, { sub: `As of ${fmtDateTime(clock.iso())} IST` });
  });

  // ---- preview the member experience as a plan (read-only, audited) ----
  r.post("/admin/preview", requireCap("members.impersonate", "plans.read"), (ctx) => {
    const plan = getPlan(ctx.str("plan", 60));
    if (!plan) return ctx.redirect("/admin/plans");
    if (!ctx.user!.caps.has("members.impersonate")) { ctx.setFlash("Previewing requires the members.impersonate permission.", "error"); return ctx.redirect("/admin/plans"); }
    audit(ctx.user!.id, "preview.as_plan", { type: "plan", id: plan.id }, { ip: ctx.ip });
    // The member site is a separate origin: hand over a signed, 30-minute, read-only preview pass.
    ctx.redirect(siteUrl(`/preview/${issuePreview("plan", ctx.user!.id, plan.id)}`));
  });

  // ---- audit trail ----
  r.get("/admin/audit", requireCap("audit.read"), (ctx) => {
    const p = page(ctx);
    const q = (ctx.query.get("q") ?? "").trim();
    const rows = all<{ action: string; target_type: string; target_id: string | null; actor: string | null; ip: string | null; created_at: string; meta: string | null; before: string | null; after: string | null }>(
      `SELECT a.*, pr.display_name AS actor FROM audit_logs a LEFT JOIN user_profiles pr ON pr.user_id = a.actor_id
        ${q ? "WHERE a.action LIKE ? OR a.target_id = ? OR pr.display_name LIKE ?" : ""} ORDER BY a.created_at DESC LIMIT ${PAGE_SIZE + 1} OFFSET ${(p - 1) * PAGE_SIZE}`,
      ...(q ? [`%${q}%`, q, `%${q}%`] : []),
    );
    adminView(ctx, "audit", "Audit trail", html`
<form class="toolbar" method="get"><div class="search-box"><label class="sr-only" for="aq">Filter</label><input id="aq" class="input" name="q" value="${q}" placeholder="Action, actor or target id"></div><button class="btn small">Filter</button></form>
${table(["When", "Actor", "Action", "Target", "Details"], rows.slice(0, PAGE_SIZE).map((a) => [fmtDateTime(a.created_at), a.actor ?? "System", html`<code>${a.action}</code>`, html`${a.target_type}<span class="hint">${a.target_id ?? ""}</span>`,
      a.meta || a.before || a.after ? html`<details><summary>View</summary><pre class="json">${[a.before && `before: ${a.before}`, a.after && `after: ${a.after}`, a.meta && `meta: ${a.meta}`].filter(Boolean).join("\n").slice(0, 3000)}</pre></details>` : ""]))}
<nav class="pager">${p > 1 ? html`<a class="btn small ghost" href="?page=${p - 1}&q=${encodeURIComponent(q)}">← Newer</a>` : html`<span></span>`}${rows.length > PAGE_SIZE ? html`<a class="btn small ghost" href="?page=${p + 1}&q=${encodeURIComponent(q)}">Older →</a>` : ""}</nav>`, { sub: "Every administrative change, append-only." });
  });

  registerAdminSite(r);
  registerAdminPlans(r);
  registerAdminMembers(r);
  registerAdminCommunity(r);
  registerAdminModeration(r);
  registerAdminMedia(r);
  registerAdminContent(r);
  registerAdminHr(r);
  registerAdminEvents(r);
  registerAdminCommerce(r);
  registerAdminFinance(r);
  registerAdminEngagement(r);
  registerAdminSettings(r);
}
