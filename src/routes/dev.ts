import { all, one } from "../db/index.ts";
import { clock, DAY } from "../lib/clock.ts";
import { fmtDateTime, money } from "../lib/format.ts";
import { HttpError, safeNext, type Router } from "../lib/http.ts";
import { config } from "../config.ts";
import { createSession, findUserByEmail } from "../domain/users.ts";
import { html } from "../lib/html.ts";
import { invalidateEntitlements } from "../domain/entitlements.ts";
import { deliverMockEvent, mockMandate } from "../domain/payments.ts";
import { publicPage } from "../views/layout.ts";
import { csrf, field, hero, postButton, statusPill, table } from "../views/ui.ts";

/** Development-only tools. Never registered in production (see app.ts). */
export function registerDev(r: Router) {
  r.get("/dev", (ctx) => {
    const subs = all<{ id: string; email: string; label: string; status: string; current_period_end: string; provider: string | null; source: string; cancel_at_period_end: number }>(
      "SELECT s.id, u.email, p.label, s.status, s.current_period_end, s.provider, s.source, s.cancel_at_period_end FROM subscriptions s JOIN users u ON u.id = s.user_id JOIN plans p ON p.id = s.plan_id ORDER BY s.updated_at DESC LIMIT 30");
    const payments = all<{ id: string; email: string; amount: number; status: string; provider_payment_id: string; kind: string }>("SELECT p.id, u.email, p.amount, p.status, p.provider_payment_id, p.kind FROM payments p JOIN users u ON u.id = p.user_id WHERE p.provider = 'mock' ORDER BY p.created_at DESC LIMIT 20");
    const offsetDays = Math.round(clock.offset() / DAY * 10) / 10;
    ctx.html(publicPage(ctx, { title: "Developer tools", noindex: true }, html`${hero("Development", "Developer tools", "Exercise the full membership lifecycle without waiting or spending money. Not available in production.")}
<section class="section-tight container"><div class="dash-grid">
  <div class="panel"><h2>Clock</h2><p>Platform time: <strong>${fmtDateTime(clock.iso())}</strong>${offsetDays ? ` (shifted ${offsetDays} days)` : ""}</p>
    <form method="post" action="/dev/clock" class="inline-grid">${csrf(ctx)}${field({ label: "Advance by days", name: "days", type: "number", value: 31, step: "0.5" })}<button class="btn small primary" type="submit">Advance & run jobs</button></form>
    <div class="card-actions">${postButton(ctx, "/dev/clock", "Reset clock", { className: "btn small ghost", fields: { reset: "1" } })}${postButton(ctx, "/dev/jobs", "Run background jobs now", { className: "btn small" })}</div></div>
  <div class="panel"><h2>Mock e-mandate</h2><p>What the "bank" does when a mock subscription renews: <strong>${mockMandate.outcome}</strong></p>
    <div class="card-actions">${(["succeed", "fail", "off"] as const).map((o) => postButton(ctx, "/dev/mandate", o === "succeed" ? "Renewals succeed" : o === "fail" ? "Renewals fail" : "No automatic renewals", { className: `btn small ${mockMandate.outcome === o ? "primary" : "ghost"}`, fields: { outcome: o } }))}</div></div>
  <div class="panel"><h2>Mailbox</h2><p>Every email the platform sends lands in the outbox.</p><a class="btn small" href="/dev/mailbox">Open mailbox</a></div>
</div></section>
<section class="section-tight container"><div class="panel"><h2>Subscriptions</h2>${table(["Member", "Plan", "Status", "Period end", "Gateway events"], subs.map((s) => [s.email, `${s.label} · ${s.source}`, statusPill(s.status), fmtDateTime(s.current_period_end),
      s.source === "purchase" ? html`${postButton(ctx, "/dev/event", "Renewal paid", { className: "btn small", fields: { type: "subscription.renewed", subscription_id: s.id } })} ${postButton(ctx, "/dev/event", "Renewal failed", { className: "btn small ghost", fields: { type: "subscription.renewal_failed", subscription_id: s.id } })}` : html`<span class="hint">complimentary</span>`]))}</div></section>
<section class="section-tight container"><div class="panel"><h2>Mock payments</h2>${table(["Member", "For", "Amount", "Status", "Gateway events"], payments.map((p) => [p.email, p.kind, money(p.amount), statusPill(p.status),
      html`${postButton(ctx, "/dev/event", "Refund in full", { className: "btn small ghost", fields: { type: "payment.refunded", payment_id: p.provider_payment_id, amount: String(p.amount) } })} ${postButton(ctx, "/dev/event", "Open dispute", { className: "btn small ghost", fields: { type: "payment.disputed", payment_id: p.provider_payment_id } })} ${postButton(ctx, "/dev/event", "Win dispute", { className: "btn small ghost", fields: { type: "payment.dispute_won", payment_id: p.provider_payment_id } })} ${postButton(ctx, "/dev/event", "Replay webhook twice", { className: "btn small ghost", fields: { type: "subscription.renewed", duplicate: "1", payment_ref: p.provider_payment_id } })}`]), { empty: "No mock payments yet — buy a membership first." })}</div></section>`));
  });

  r.post("/dev/clock", async (ctx) => {
    if (ctx.str("reset")) clock.reset(); else clock.advance(Number(ctx.str("days") || 0) * DAY);
    invalidateEntitlements(null);
    const { runJobs } = await import("../server.ts");
    await runJobs();
    ctx.setFlash(`Clock is now ${fmtDateTime(clock.iso())}. Jobs ran.`);
    ctx.redirect("/dev");
  });

  r.post("/dev/jobs", async (ctx) => {
    const { runJobs } = await import("../server.ts");
    await runJobs();
    ctx.setFlash("Background jobs ran.");
    ctx.redirect("/dev");
  });

  r.post("/dev/mandate", (ctx) => {
    const o = ctx.str("outcome");
    if (o === "succeed" || o === "fail" || o === "off") mockMandate.outcome = o;
    ctx.redirect("/dev");
  });

  r.post("/dev/event", async (ctx) => {
    const type = ctx.str("type");
    const data: Record<string, unknown> = {};
    if (type.startsWith("subscription.")) {
      const subId = ctx.str("subscription_id") || one<{ subscription_id: string }>("SELECT subscription_id FROM payments WHERE provider_payment_id = ?", ctx.str("payment_ref"))?.subscription_id;
      const sub = subId ? one<{ plan_id: string; interval: string }>("SELECT plan_id, interval FROM subscriptions WHERE id = ?", subId) : undefined;
      if (!sub) throw new HttpError(400, "That payment isn't linked to a subscription.");
      const plan = one<{ monthly_price: number; annual_price: number }>("SELECT monthly_price, annual_price FROM plans WHERE id = ?", sub.plan_id)!;
      Object.assign(data, { subscription_id: subId, payment_id: `pay_dev_${Date.now()}`, amount: sub.interval === "year" ? plan.annual_price : plan.monthly_price, currency: "INR", method: "upi_autopay", reason: "Simulated" });
    } else Object.assign(data, { payment_id: ctx.str("payment_id"), amount: Number(ctx.str("amount") || 0), refund_id: `dev_rfd_${Date.now()}` });
    const res = await deliverMockEvent(type, data, { duplicate: ctx.bool("duplicate") });
    ctx.setFlash(`Sent signed ${type}${ctx.bool("duplicate") ? " twice (second is ignored as a duplicate)" : ""} → HTTP ${res.status}.`, res.status === 200 ? "success" : "error");
    ctx.redirect("/dev");
  });

  r.get("/dev/mailbox", (ctx) => {
    const mails = all<{ id: string; to_email: string; subject: string; body_text: string; created_at: string }>("SELECT * FROM email_outbox ORDER BY created_at DESC LIMIT 60");
    const link = (t: string) => t.split(/(https?:\/\/\S+)/g).map((part, i) => (i % 2 ? html`<a href="${part}">${part}</a>` : part));
    ctx.html(publicPage(ctx, { title: "Dev mailbox", noindex: true }, html`${hero("Development", "Mailbox", "Every email KUHU has sent, newest first.")}
<section class="section-tight container">${mails.length ? mails.map((m) => html`<details class="panel mail"><summary><strong>${m.subject}</strong><span class="hint">to ${m.to_email} · ${fmtDateTime(m.created_at)}</span></summary><pre class="mail-body">${link(m.body_text)}</pre></details>`) : html`<div class="empty-state">No mail yet.</div>`}</section>`));
  });
}

/**
 * Development-only one-click sign-in (used for screenshots and demos). Registered on both
 * applications only when DEV_TOOLS is on; never available in production.
 */
export function registerDevLogin(r: Router) {
  r.get("/dev/login-as", (ctx) => {
    if (config.isProd) throw new HttpError(404, "Not found.");
    const user = findUserByEmail(ctx.query.get("email") ?? "");
    if (!user) throw new HttpError(404, "No such account.");
    const token = createSession(user.id, { ip: ctx.ip, userAgent: "dev-login", mfaVerified: true });
    ctx.setCookie(ctx.cookieName("kuhu_sid"), token, { maxAgeSec: 86_400 });
    const theme = ctx.query.get("theme");
    if (theme === "dark" || theme === "light") ctx.setCookie("kuhu_erp_theme", theme, { maxAgeSec: 86_400, httpOnly: false });
    ctx.redirect(safeNext(ctx.query.get("next"), ctx.app === "erp" ? "/admin" : "/home"));
  });
}
