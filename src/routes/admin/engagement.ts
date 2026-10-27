import { runtime } from "../../config.ts";
import { all, insert, one, parseJson, run } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDateTime, toCsv } from "../../lib/format.ts";
import { HttpError, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { renderMarkdown } from "../../lib/markdown.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { notify, sendEmail } from "../../domain/notify.ts";
import { listPlans } from "../../domain/plans.ts";
import { getTicket, KIND_LABEL, replyToTicket, ticketMeta, ticketReplies, type TicketRow } from "../../domain/support.ts";
import { INTERESTS } from "../../domain/users.ts";
import { checkbox, csrf, field, pill, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt } from "./kit.ts";

const engTabs = (active: string) => tabs([
  { href: "/admin/engagement", label: "Broadcasts", active: active === "broadcasts" },
  { href: "/admin/engagement/campaigns", label: "Newsletters", active: active === "campaigns" },
  { href: "/admin/engagement/subscribers", label: "Subscribers", active: active === "subscribers" },
]);

interface Segment { plans: string[]; interests: string[]; audience: "subscribers" | "members" }

/** Newsletter recipients: only people with active opt-in consent. */
function audience(seg: Segment) {
  const rows = all<{ email: string; token: string; user_id: string | null; interests: string | null }>(
    `SELECT n.email, n.token, n.user_id, p.interests FROM newsletter_subscribers n LEFT JOIN user_profiles p ON p.user_id = n.user_id WHERE n.unsubscribed_at IS NULL`,
  );
  return rows.filter((r) => {
    if (seg.audience === "members" && !r.user_id) return false;
    if (seg.plans.length && !(r.user_id && one(`SELECT 1 FROM subscriptions WHERE user_id = ? AND status IN ('active','trialing','past_due') AND plan_id IN (${seg.plans.map(() => "?").join(",")})`, r.user_id, ...seg.plans))) return false;
    if (seg.interests.length && !seg.interests.some((i) => (r.interests ?? "").includes(`"${i}"`))) return false;
    return true;
  });
}

export function registerAdminEngagement(r: Router) {
  r.get("/admin/engagement", requireCap("engagement.send", "newsletter.send"), (ctx) => {
    if (!ctx.user!.caps.has("engagement.send")) return ctx.redirect("/admin/engagement/campaigns");
    const recent = all<{ title: string; n: number; created_at: string }>("SELECT title, COUNT(*) AS n, MIN(created_at) AS created_at FROM notifications WHERE type = 'broadcast' GROUP BY title, substr(created_at, 1, 16) ORDER BY created_at DESC LIMIT 20");
    adminView(ctx, "engagement", "Engagement", html`${engTabs("broadcasts")}
<form class="panel" method="post" action="/admin/engagement/broadcast">${csrf(ctx)}<h2>In-app broadcast</h2><div class="form-grid">
  ${field({ label: "Title", name: "title", required: true, maxlength: 120, full: true })}${field({ label: "Message", name: "body", type: "textarea", rows: 3, full: true, maxlength: 500 })}
  ${field({ label: "Link (optional)", name: "link", placeholder: "/calendar" })}
  <div class="field full"><span class="label">Plans (none = all active members)</span><div class="chip-checks">${listPlans().map((p) => html`<label class="chip-check"><input type="checkbox" name="plans" value="${p.id}"><span>${p.label}</span></label>`)}</div></div>
</div>${checkbox("email", "Also send as a service email", false, { hint: "Only for important account or community news." })}<div class="form-actions"><button class="btn primary small" type="submit" data-confirm="Send this broadcast now?">Send broadcast</button></div></form>
<section class="panel"><h2>Recent broadcasts</h2>${table(["Sent", "Title", "Recipients"], recent.map((b) => [fmtDateTime(b.created_at), b.title, b.n]), { empty: "None yet." })}</section>`, { sub: "Real-time in-app notifications to members, segmented by plan." });
  });

  r.post("/admin/engagement/broadcast", requireCap("engagement.send"), (ctx) => attempt(ctx, "/admin/engagement", () => {
    const title = ctx.str("title", 120);
    if (!title) throw new Error("A title is required.");
    const plans = ctx.arr("plans");
    const users = all<{ user_id: string; email: string }>(
      `SELECT DISTINCT s.user_id, u.email FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE s.status IN ('active','trialing','past_due') AND u.status = 'active' ${plans.length ? `AND s.plan_id IN (${plans.map(() => "?").join(",")})` : ""}`, ...plans);
    const link = ctx.str("link", 300);
    for (const u of users) {
      notify(u.user_id, { type: "broadcast", title, body: ctx.str("body", 500), link: link.startsWith("/") ? link : undefined });
      if (ctx.bool("email")) sendEmail(u.email, title, ctx.str("body", 500), "broadcast");
    }
    audit(ctx.user!.id, "engagement.broadcast", { type: "broadcast" }, { meta: { title, recipients: users.length, plans } });
    return `Sent to ${users.length} member(s).`;
  }));

  r.get("/admin/engagement/campaigns", requireCap("newsletter.send", "content.write"), (ctx) => {
    const campaigns = all<{ id: string; subject: string; status: string; sent_count: number; sent_at: string | null; created_at: string; segment: string }>("SELECT * FROM campaigns ORDER BY created_at DESC");
    const subs = one<{ n: number }>("SELECT COUNT(*) AS n FROM newsletter_subscribers WHERE unsubscribed_at IS NULL")?.n ?? 0;
    adminView(ctx, "engagement", "Newsletters", html`${engTabs("campaigns")}
${table(["Subject", "Audience", "Status", "Sent", ""], campaigns.map((c) => { const s = parseJson<Segment>(c.segment, { plans: [], interests: [], audience: "subscribers" }); return [c.subject, `${s.audience}${s.plans.length ? ` · ${s.plans.length} plan(s)` : ""}${s.interests.length ? ` · ${s.interests.join(", ")}` : ""}`, statusPill(c.status), c.sent_at ? `${c.sent_count} · ${fmtDateTime(c.sent_at)}` : "—", html`<a class="btn small" href="/admin/engagement/campaigns/${c.id}">${c.status === "draft" ? "Edit" : "View"}</a>`]; }), { empty: "No newsletters yet." })}`,
    { sub: `${subs} people have opted in. Every send includes a one-click unsubscribe link.`, actions: html`<a class="btn small primary" href="/admin/engagement/campaigns/new">New newsletter</a>` });
  });

  r.get("/admin/engagement/campaigns/:id", requireCap("newsletter.send", "content.write"), (ctx) => {
    const c = ctx.params.id === "new" ? null : one<{ id: string; subject: string; body: string; status: string; segment: string; sent_count: number }>("SELECT * FROM campaigns WHERE id = ?", ctx.params.id);
    if (ctx.params.id !== "new" && !c) throw new HttpError(404, "Newsletter not found.");
    const seg = parseJson<Segment>(c?.segment, { plans: [], interests: [], audience: "subscribers" });
    const sent = c?.status === "sent";
    adminView(ctx, "engagement", c ? c.subject : "New newsletter", html`${engTabs("campaigns")}
<div class="split wide-left"><form class="panel" method="post" action="/admin/engagement/campaigns/${c?.id ?? "new"}">${csrf(ctx)}
  ${field({ label: "Subject", name: "subject", value: c?.subject, required: true })}${field({ label: "Letter (Markdown)", name: "body", type: "textarea", rows: 14, value: c?.body })}
  ${field({ label: "Audience", name: "audience", type: "select", value: seg.audience, options: [["subscribers", "All opted-in subscribers"], ["members", "Opted-in members only"]] })}
  <div class="field"><span class="label">Plans</span><div class="chip-checks">${listPlans().map((p) => html`<label class="chip-check"><input type="checkbox" name="plans" value="${p.id}" ${seg.plans.includes(p.id) ? raw("checked") : ""}><span>${p.label}</span></label>`)}</div></div>
  <div class="field"><span class="label">Interests</span><div class="chip-checks">${INTERESTS.map((i) => html`<label class="chip-check"><input type="checkbox" name="interests" value="${i}" ${seg.interests.includes(i) ? raw("checked") : ""}><span>${i}</span></label>`)}</div></div>
  ${sent ? html`<p class="notice">Sent to ${c!.sent_count} people.</p>` : html`<div class="form-actions"><button class="btn" type="submit" name="intent" value="save">Save draft</button>${ctx.user!.caps.has("newsletter.send") && c ? html`<button class="btn primary" type="submit" name="intent" value="send" data-confirm="Send to ${audience(seg).length} recipients now?">Send to ${audience(seg).length}</button>` : ""}</div>`}
</form><aside class="panel"><h2>Preview</h2><div class="prose newsletter-preview">${raw(renderMarkdown(c?.body ?? "*Your letter will appear here.*"))}</div></aside></div>`);
  });

  r.post("/admin/engagement/campaigns/:id", requireCap("newsletter.send", "content.write"), (ctx) => attempt(ctx, "/admin/engagement/campaigns", () => {
    const seg: Segment = { plans: ctx.arr("plans"), interests: ctx.arr("interests").filter((i) => INTERESTS.includes(i)), audience: ctx.str("audience") === "members" ? "members" : "subscribers" };
    const subject = ctx.str("subject", 200), body = ctx.str("body", 50_000);
    if (!subject) throw new Error("A subject is required.");
    let id = ctx.params.id;
    if (id === "new") { id = newId("cmp"); insert("campaigns", { id, subject, body, segment: JSON.stringify(seg), status: "draft", created_by: ctx.user!.id, created_at: clock.iso() }); }
    else {
      if (one<{ status: string }>("SELECT status FROM campaigns WHERE id = ?", id)?.status === "sent") throw new Error("This newsletter was already sent.");
      run("UPDATE campaigns SET subject = ?, body = ?, segment = ? WHERE id = ?", subject, body, JSON.stringify(seg), id);
    }
    if (ctx.str("intent") === "send") {
      if (!ctx.user!.caps.has("newsletter.send")) throw new Error("Sending requires newsletter.send.");
      const list = audience(seg);
      for (const s of list) sendEmail(s.email, subject, `${body}\n\n—\nUnsubscribe: ${runtime.baseUrl}/newsletter/unsubscribe/${s.token}`, "newsletter");
      run("UPDATE campaigns SET status = 'sent', sent_count = ?, sent_at = ? WHERE id = ?", list.length, clock.iso(), id);
      audit(ctx.user!.id, "newsletter.sent", { type: "campaign", id }, { meta: { recipients: list.length } });
      ctx.setFlash(`Sent to ${list.length} people.`);
      return ctx.redirect("/admin/engagement/campaigns");
    }
    ctx.setFlash("Draft saved.");
    ctx.redirect(`/admin/engagement/campaigns/${id}`);
  }));

  r.get("/admin/engagement/subscribers", requireCap("newsletter.send", "content.write"), (ctx) => {
    const rows = all<{ email: string; source: string; consent_at: string; unsubscribed_at: string | null; user_id: string | null }>("SELECT * FROM newsletter_subscribers ORDER BY created_at DESC LIMIT 500");
    adminView(ctx, "engagement", "Subscribers", html`${engTabs("subscribers")}
${table(["Email", "Source", "Consented", "Status"], rows.map((s) => [s.email, s.source, fmtDateTime(s.consent_at), s.unsubscribed_at ? pill("unsubscribed") : pill(s.user_id ? "member" : "subscribed", "ok")]), { empty: "No subscribers yet." })}`,
    { actions: html`<a class="btn small" href="/admin/engagement/subscribers.csv">Export opted-in list</a>` });
  });

  r.get("/admin/engagement/subscribers.csv", requireCap("newsletter.send"), (ctx) => {
    audit(ctx.user!.id, "newsletter.exported", { type: "subscribers" }, { ip: ctx.ip });
    ctx.send(200, toCsv([["email", "source", "consent_at"], ...all<Record<string, string>>("SELECT email, source, consent_at FROM newsletter_subscribers WHERE unsubscribed_at IS NULL").map((s) => [s.email, s.source, s.consent_at])]), "text/csv; charset=utf-8", { "Content-Disposition": 'attachment; filename="kuhu-subscribers.csv"' });
  });

  // ---------------- support ----------------
  r.get("/admin/support", requireCap("support.read"), (ctx) => {
    const kind = ctx.query.get("kind") ?? "", status = ctx.query.get("status") ?? "open";
    const rows = all<TicketRow & { assignee: string | null }>(
      `SELECT t.*, p.display_name AS assignee FROM support_tickets t LEFT JOIN user_profiles p ON p.user_id = t.assigned_to WHERE 1 = 1 ${kind ? "AND t.kind = ?" : ""} ${status === "open" ? "AND t.status IN ('open','in_progress')" : status ? "AND t.status = ?" : ""} ORDER BY t.created_at DESC LIMIT 200`,
      ...(kind ? [kind] : []), ...(status && status !== "open" ? [status] : []));
    adminView(ctx, "support", "Support", html`
<div class="filter-row spaced">${[["", "All kinds"], ...Object.entries(KIND_LABEL)].map(([k, l]) => html`<a class="filter-chip ${kind === k ? "active" : ""}" href="/admin/support?kind=${k}&status=${status}">${l}</a>`)}</div>
<div class="filter-row">${[["open", "Open"], ["resolved", "Resolved"], ["closed", "Closed"], ["", "All"]].map(([k, l]) => html`<a class="filter-chip ${status === k ? "active" : ""}" href="/admin/support?kind=${kind}&status=${k}">${l}</a>`)}</div>
${table(["Ticket", "From", "Kind", "Subject", "Status", "Owner", ""], rows.map((t) => [t.number, html`${t.name}<span class="hint">${t.email}</span>`, KIND_LABEL[t.kind], t.subject, statusPill(t.status), t.assignee ?? "—", html`<a class="btn small" href="/admin/support/${t.id}">Open</a>`]), { empty: "Inbox zero." })}`,
    { sub: "Contact, consultation, concierge and career requests in one inbox." });
  });

  r.get("/admin/support/:id", requireCap("support.read"), (ctx) => {
    const t = getTicket(ctx.params.id);
    if (!t) throw new HttpError(404, "Ticket not found.");
    const meta = ticketMeta(t);
    adminView(ctx, "support", `${t.number} · ${t.subject}`, html`
<div class="split wide-left"><section class="panel"><p class="hint">${t.name} · ${t.email} · ${fmtDateTime(t.created_at)}</p><blockquote class="ticket-body">${t.body}</blockquote>
  <div class="thread">${ticketReplies(t.id).map((x) => html`<div class="reply ${x.internal ? "internal" : ""}"><strong>${x.author ?? "KUHU"}</strong> ${x.internal ? pill("internal note", "warn") : ""} <span class="hint inline">${fmtDateTime(x.created_at)}</span><p>${x.body}</p></div>`)}</div>
  ${ctx.user!.caps.has("support.write") ? html`<form method="post" action="/admin/support/${t.id}" class="spaced">${csrf(ctx)}${field({ label: "Reply", name: "body", type: "textarea", rows: 4, required: true })}
    <div class="form-actions">${checkbox("internal", "Internal note (not sent)", false)}${field({ label: "Then set status", name: "status", type: "select", value: "in_progress", options: [["in_progress", "In progress"], ["resolved", "Resolved"], ["closed", "Closed"]] })}<button class="btn primary small" type="submit">Send</button></div></form>` : ""}</section>
<aside class="panel"><ul class="detail-list"><li><span>Status</span>${statusPill(t.status)}</li><li><span>Kind</span>${KIND_LABEL[t.kind]}</li>${Object.entries(meta).filter(([, v]) => v).map(([k, v]) => html`<li><span>${k}</span>${v}</li>`)}${t.user_id ? html`<li><span>Member</span><a href="/admin/members/${t.user_id}">View record</a></li>` : ""}</ul></aside></div>`);
  });

  r.post("/admin/support/:id", requireCap("support.write"), (ctx) => attempt(ctx, `/admin/support/${ctx.params.id}`, () => {
    if (!getTicket(ctx.params.id)) throw new Error("Ticket not found.");
    const status = ctx.str("status") as TicketRow["status"];
    replyToTicket(ctx.params.id, ctx.user!.id, ctx.str("body", 5000), ctx.bool("internal"), ["in_progress", "resolved", "closed"].includes(status) ? status : undefined);
    return ctx.bool("internal") ? "Note added." : "Reply sent.";
  }));
}
