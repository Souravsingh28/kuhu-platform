import { all, insert, one, parseJson, run } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDate, fmtDateTime, money, parseMoney, toCsv } from "../../lib/format.ts";
import { HttpError, type Router } from "../../lib/http.ts";
import { html } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { getEntitlements } from "../../domain/entitlements.ts";
import { applySanction, revokeSanction } from "../../domain/moderation.ts";
import { requestRefund } from "../../domain/payments.ts";
import { listPlans } from "../../domain/plans.ts";
import { STATUS_LABEL, grantComplimentary, membershipTimeline, terminateNow } from "../../domain/subscriptions.ts";
import { eraseUser, getProfile, getUser, revokeAllSessions } from "../../domain/users.ts";
import { avatar, csrf, field, pill, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt, page, PAGE_SIZE } from "./kit.ts";

interface MemberRow { id: string; email: string; status: string; created_at: string; last_login_at: string | null; display_name: string; avatar: string; plan: string | null; sub_status: string | null; period_end: string | null; roles: string | null }

function memberQuery(filters: { q: string; status: string; plan: string }, limit: number, offset: number) {
  const where = ["u.status != 'erased'"];
  const params: (string | number)[] = [];
  if (filters.q) { where.push("(u.email LIKE ? OR p.display_name LIKE ? OR u.id = ?)"); params.push(`%${filters.q}%`, `%${filters.q}%`, filters.q); }
  if (filters.status === "staff") where.push("EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id)");
  else if (filters.status === "none") where.push("s.id IS NULL");
  else if (filters.status === "suspended") where.push("u.status = 'suspended'");
  else if (filters.status) { where.push("s.status = ?"); params.push(filters.status); }
  if (filters.plan) { where.push("s.plan_id = ?"); params.push(filters.plan); }
  return all<MemberRow>(
    `SELECT u.id, u.email, u.status, u.created_at, u.last_login_at, p.display_name, p.avatar, pl.label AS plan, s.status AS sub_status, s.current_period_end AS period_end,
            (SELECT GROUP_CONCAT(role_key, ', ') FROM user_roles r WHERE r.user_id = u.id) AS roles
       FROM users u JOIN user_profiles p ON p.user_id = u.id
       LEFT JOIN subscriptions s ON s.id = (SELECT id FROM subscriptions s2 WHERE s2.user_id = u.id AND s2.status != 'pending' ORDER BY (s2.status IN ('active','trialing','past_due')) DESC, s2.updated_at DESC LIMIT 1)
       LEFT JOIN plans pl ON pl.id = s.plan_id
      WHERE ${where.join(" AND ")} ORDER BY u.created_at DESC LIMIT ${limit} OFFSET ${offset}`, ...params,
  );
}

const memberTabs = (active: string, pending: number) => tabs([
  { href: "/admin/members", label: "Directory", active: active === "list" },
  { href: "/admin/members/requests", label: "Data requests", active: active === "requests", count: pending },
]);

export function registerAdminMembers(r: Router) {
  r.get("/admin/members", requireCap("members.read"), (ctx) => {
    const f = { q: (ctx.query.get("q") ?? "").trim().slice(0, 100), status: ctx.query.get("status") ?? "", plan: ctx.query.get("plan") ?? "" };
    const p = page(ctx);
    const rows = memberQuery(f, PAGE_SIZE + 1, (p - 1) * PAGE_SIZE);
    const qs = `q=${encodeURIComponent(f.q)}&status=${encodeURIComponent(f.status)}&plan=${encodeURIComponent(f.plan)}`;
    const pending = one<{ n: number }>("SELECT COUNT(*) AS n FROM data_requests WHERE status = 'pending'")?.n ?? 0;
    adminView(ctx, "members", "Members", html`${memberTabs("list", pending)}
<form class="toolbar" method="get" action="/admin/members">
  <div class="search-box"><label class="sr-only" for="mq">Search</label><input id="mq" class="input" name="q" value="${f.q}" placeholder="Name, email or id"></div>
  ${field({ label: "Status", name: "status", type: "select", value: f.status, options: [["", "Any status"], ["active", "Active"], ["trialing", "Trial"], ["past_due", "Renewal due"], ["expired", "Expired"], ["canceled", "Canceled"], ["refunded", "Refunded"], ["disputed", "Disputed"], ["none", "No membership"], ["suspended", "Suspended accounts"], ["staff", "Staff"]] })}
  ${field({ label: "Plan", name: "plan", type: "select", value: f.plan, options: [["", "Any plan"], ...listPlans(true).map((x) => [x.id, x.label] as [string, string])] })}
  <button class="btn small" type="submit">Filter</button>
</form>
${table(["Member", "Plan", "Status", "Through", "Joined", "Last seen"], rows.slice(0, PAGE_SIZE).map((m) => [
      html`<a class="member-cell" href="/admin/members/${m.id}">${avatar(m.avatar, m.display_name, "sm")}<span><strong>${m.display_name}</strong><span class="hint">${m.email}</span></span></a>${m.roles ? pill(m.roles.replace(/_/g, " "), "info") : ""}${m.status === "suspended" ? pill("suspended", "bad") : ""}`,
      m.plan ?? "—", m.sub_status ? statusPill(m.sub_status, STATUS_LABEL[m.sub_status as keyof typeof STATUS_LABEL]) : "—", fmtDate(m.period_end), fmtDate(m.created_at), fmtDate(m.last_login_at),
    ]), { empty: "No members match." })}
<nav class="pager">${p > 1 ? html`<a class="btn small ghost" href="?${qs}&page=${p - 1}">← Previous</a>` : html`<span></span>`}${rows.length > PAGE_SIZE ? html`<a class="btn small ghost" href="?${qs}&page=${p + 1}">Next →</a>` : ""}</nav>`,
    { actions: ctx.user!.caps.has("members.export") ? html`<a class="btn small" href="/admin/members/export.csv?${qs}">Export CSV</a>` : null });
  });

  r.get("/admin/members/export.csv", requireCap("members.export"), (ctx) => {
    const f = { q: (ctx.query.get("q") ?? "").trim(), status: ctx.query.get("status") ?? "", plan: ctx.query.get("plan") ?? "" };
    const rows = memberQuery(f, 50_000, 0);
    audit(ctx.user!.id, "members.exported", { type: "members" }, { meta: { filters: f, count: rows.length }, ip: ctx.ip });
    ctx.send(200, toCsv([["id", "name", "email", "plan", "status", "access_through", "joined", "last_login"], ...rows.map((m) => [m.id, m.display_name, m.email, m.plan ?? "", m.sub_status ?? "", m.period_end ?? "", m.created_at, m.last_login_at ?? ""])]),
      "text/csv; charset=utf-8", { "Content-Disposition": `attachment; filename="kuhu-members-${clock.iso().slice(0, 10)}.csv"`, "Cache-Control": "no-store" });
  });

  r.get("/admin/members/requests", requireCap("members.read"), (ctx) => {
    const rows = all<{ id: string; user_id: string; type: string; status: string; created_at: string; email: string; display_name: string }>("SELECT d.*, u.email, p.display_name FROM data_requests d JOIN users u ON u.id = d.user_id JOIN user_profiles p ON p.user_id = d.user_id ORDER BY d.status = 'pending' DESC, d.created_at DESC LIMIT 200");
    const pending = rows.filter((x) => x.status === "pending").length;
    adminView(ctx, "members", "Data requests", html`${memberTabs("requests", pending)}
${table(["Member", "Type", "Status", "Requested", ""], rows.map((d) => [html`<a href="/admin/members/${d.user_id}">${d.display_name}</a><span class="hint">${d.email}</span>`, d.type, statusPill(d.status), fmtDateTime(d.created_at),
      d.status === "pending" && d.type === "erasure" && ctx.user!.caps.has("members.erase") ? html`${postButton(ctx, `/admin/members/${d.user_id}/erase`, "Erase now", { className: "btn small primary", confirm: "Permanently erase this member's personal data?" })} ${postButton(ctx, `/admin/members/requests/${d.id}/reject`, "Reject", { className: "btn small ghost" })}` : ""]), { empty: "No requests." })}`,
    { sub: "Privacy requests: exports complete instantly; erasures are reviewed (e.g. active subscription, disputes) then processed." });
  });

  r.post("/admin/members/requests/:id/reject", requireCap("members.erase"), (ctx) => attempt(ctx, "/admin/members/requests", () => {
    run("UPDATE data_requests SET status = 'rejected', handled_by = ?, completed_at = ? WHERE id = ?", ctx.user!.id, clock.iso(), ctx.params.id);
    audit(ctx.user!.id, "privacy.erasure_rejected", { type: "data_request", id: ctx.params.id });
    return "Request rejected.";
  }));

  r.get("/admin/members/:id", requireCap("members.read"), (ctx) => {
    const u = getUser(ctx.params.id);
    if (!u) throw new HttpError(404, "Member not found.");
    const p = getProfile(u.id)!;
    const ent = getEntitlements(u.id);
    const caps = ctx.user!.caps;
    const subs = all<{ id: string; label: string; status: string; interval: string; source: string; current_period_start: string; current_period_end: string; cancel_at_period_end: number; note: string }>("SELECT s.*, p.label FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.user_id = ? ORDER BY s.created_at DESC", u.id);
    const payments = caps.has("finance.read") || caps.has("refunds.request") ? all<{ id: string; kind: string; amount: number; refunded_amount: number; status: string; method: string; created_at: string; provider_payment_id: string }>("SELECT * FROM payments WHERE user_id = ? ORDER BY created_at DESC", u.id) : [];
    const sanctions = all<{ id: string; type: string; scope: string; reason: string; expires_at: string | null; created_at: string; revoked_at: string | null }>("SELECT * FROM sanctions WHERE user_id = ? ORDER BY created_at DESC", u.id);
    const notes = all<{ body: string; created_at: string; author: string | null }>("SELECT n.body, n.created_at, p.display_name AS author FROM moderation_notes n LEFT JOIN user_profiles p ON p.user_id = n.author_id WHERE n.subject_user_id = ? ORDER BY n.created_at DESC", u.id);
    const bookings = all<{ title: string; starts_at: string; status: string; checked_in_at: string | null }>("SELECT e.title, e.starts_at, b.status, b.checked_in_at FROM bookings b JOIN events e ON e.id = b.event_id WHERE b.user_id = ? ORDER BY e.starts_at DESC LIMIT 20", u.id);
    const tickets = caps.has("support.read") ? all<{ id: string; number: string; subject: string; status: string; created_at: string }>("SELECT * FROM support_tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 20", u.id) : [];
    const roles = all<{ role_key: string }>("SELECT role_key FROM user_roles WHERE user_id = ?", u.id).map((x) => x.role_key);
    const timeline = membershipTimeline(u.id);
    const interests = parseJson<string[]>(p.interests, []);
    audit(ctx.user!.id, "member.viewed", { type: "user", id: u.id });
    adminView(ctx, "members", p.display_name, html`
<div class="split">
  <section class="panel member-profile">${avatar(p.avatar, p.display_name, "lg")}
    <ul class="detail-list"><li><span>Email</span>${u.email} ${u.email_verified_at ? pill("verified", "ok") : pill("unverified", "warn")}</li><li><span>Account</span>${statusPill(u.status)}${roles.length ? html` ${pill(roles.join(", ").replace(/_/g, " "), "info")}` : ""}</li>
      <li><span>Joined</span>${fmtDateTime(u.created_at)} · last seen ${fmtDateTime(u.last_login_at)}</li><li><span>City</span>${p.city || "—"}</li><li><span>Interests</span>${interests.join(", ") || "—"}</li>
      <li><span>Privacy</span>Directory ${p.directory_opt_in ? "on" : "off"} · messages from ${p.dm_preference} · MFA ${u.mfa_enabled_at ? "on" : "off"}</li>
      <li><span>Entitlements now</span>${Object.keys(ent.features).join(", ") || "None"}${ent.suspended ? html` ${pill("community suspended", "bad")}` : ""}</li></ul>
    ${p.bio ? html`<p>${p.bio}</p>` : ""}
    ${caps.has("members.write") ? html`<div class="page-actions">${postButton(ctx, `/admin/members/${u.id}/verify-badge`, p.verified_badge ? "Remove verified badge" : "Give verified badge", { className: "btn small ghost" })}${u.email_verified_at ? "" : postButton(ctx, `/admin/members/${u.id}/verify-email`, "Mark email verified", { className: "btn small ghost" })}${postButton(ctx, `/admin/members/${u.id}/sessions`, "Sign out all devices", { className: "btn small ghost", confirm: "Sign this member out everywhere?" })}</div>` : ""}
  </section>
  <section class="panel"><h2>Membership</h2>
    ${table(["Plan", "Status", "Period", "Source", ""], subs.map((s) => [s.label, html`${statusPill(s.status)}${s.cancel_at_period_end ? pill("ends at period close", "warn") : ""}`, html`${fmtDate(s.current_period_start)} → ${fmtDate(s.current_period_end)}`, html`${s.source}<span class="hint">${s.note}</span>`,
      ["active", "trialing", "past_due"].includes(s.status) && caps.has("grants.write") ? html`<details><summary class="text-link">End now</summary><form method="post" action="/admin/members/${u.id}/terminate/${s.id}">${csrf(ctx)}${field({ label: "Reason (audited)", name: "reason", required: true })}<button class="btn small" type="submit">End immediately</button></form></details>` : ""]), { empty: "No memberships." })}
    ${caps.has("grants.write") ? html`<details class="spaced"><summary class="btn small">Grant complimentary membership</summary><form class="form-grid" method="post" action="/admin/members/${u.id}/grant">${csrf(ctx)}
      ${field({ label: "Plan", name: "plan_id", type: "select", options: listPlans().map((x) => [x.id, x.label] as [string, string]) })}${field({ label: "Days", name: "days", type: "number", value: 30, min: 1 })}${field({ label: "Reason", name: "reason", required: true, full: true })}
      <div class="form-actions full"><button class="btn small primary" type="submit">Grant</button></div></form></details>` : ""}
  </section>
</div>
<div class="dash-grid">
  <section class="panel"><h2>Timeline</h2>${timeline.length ? html`<ol class="timeline compact">${timeline.slice(0, 20).map((t) => html`<li><span class="timeline-symbol">✧</span><div><h4>${t.type.replace(/_/g, " ")} · ${t.plan_label}</h4><p>${fmtDateTime(t.created_at)}${t.actor_id ? " · staff" : ""}</p></div></li>`)}</ol>` : html`<p class="hint">No events.</p>`}</section>
  ${payments.length ? html`<section class="panel"><h2>Payments</h2>${table(["Date", "For", "Amount", "Status", ""], payments.map((x) => [fmtDate(x.created_at), x.kind, html`${money(x.amount)}${x.refunded_amount ? html`<span class="hint">refunded ${money(x.refunded_amount)}</span>` : ""}`, statusPill(x.status),
      caps.has("refunds.request") && x.amount > x.refunded_amount && x.status !== "disputed" ? html`<details><summary class="text-link">Refund</summary><form method="post" action="/admin/finance/payments/${x.id}/refund">${csrf(ctx)}<input type="hidden" name="back" value="/admin/members/${u.id}">${field({ label: "Amount (₹)", name: "amount", value: (x.amount - x.refunded_amount) / 100 })}${field({ label: "Reason", name: "reason", required: true })}<button class="btn small" type="submit">Request refund</button></form></details>` : ""]))}</section>` : ""}
  <section class="panel"><h2>Sanctions</h2>${table(["Type", "Reason", "Until", ""], sanctions.map((s) => [html`${s.type}<span class="hint">${s.scope}</span>`, s.reason, s.revoked_at ? "lifted" : s.expires_at ? fmtDateTime(s.expires_at) : "indefinite", !s.revoked_at && caps.has("sanctions.write") ? postButton(ctx, `/admin/members/${u.id}/sanctions/${s.id}/revoke`, "Lift", { className: "btn small ghost" }) : ""]), { empty: "None." })}
    ${caps.has("sanctions.write") ? html`<details class="spaced"><summary class="btn small">Apply a sanction</summary><form class="form-grid" method="post" action="/admin/members/${u.id}/sanction">${csrf(ctx)}
      ${field({ label: "Type", name: "type", type: "select", options: [["warning", "Warning"], ["mute", "Mute (can read, can't post)"], ["suspension", "Suspend community access"], ["ban", "Ban account"]] })}
      ${field({ label: "Duration (minutes, blank = indefinite)", name: "minutes", type: "number", min: 1 })}${field({ label: "Reason (shown to member)", name: "reason", required: true, full: true })}
      <div class="form-actions full"><button class="btn small primary" type="submit">Apply</button></div></form></details>` : ""}</section>
  <section class="panel"><h2>Staff notes</h2>${notes.length ? html`<div class="list">${notes.map((n) => html`<div class="list-item column"><p>${n.body}</p><span class="hint">${n.author ?? "Staff"} · ${fmtDateTime(n.created_at)}</span></div>`)}</div>` : html`<p class="hint">No notes.</p>`}
    ${caps.has("members.write") || caps.has("moderation.review") ? html`<form method="post" action="/admin/members/${u.id}/note" class="spaced">${csrf(ctx)}${field({ label: "Add a note (staff only)", name: "body", type: "textarea", rows: 2, required: true })}<button class="btn small" type="submit">Add note</button></form>` : ""}</section>
  <section class="panel"><h2>Bookings</h2>${table(["Event", "When", "Status"], bookings.map((b) => [b.title, fmtDateTime(b.starts_at), b.checked_in_at ? statusPill("completed", "attended") : statusPill(b.status)]), { empty: "None." })}</section>
  ${tickets.length ? html`<section class="panel"><h2>Support history</h2>${table(["Ticket", "Subject", "Status"], tickets.map((t) => [html`<a href="/admin/support/${t.id}">${t.number}</a>`, t.subject, statusPill(t.status)]))}</section>` : ""}
</div>
${caps.has("members.erase") && u.status !== "erased" ? html`<section class="panel danger-zone"><h2>Erase member</h2><p>Removes personal data and community content permanently. Invoices and ledger entries are kept de-identified.</p>${postButton(ctx, `/admin/members/${u.id}/erase`, "Erase this member", { className: "btn small", confirm: "This cannot be undone. Erase this member?" })}</section>` : ""}`,
    { sub: html`${u.email} · <code>${u.id}</code>` });
  });

  const memberAction = (path: string, cap: Parameters<typeof requireCap>[0], fn: (ctx: Parameters<Parameters<Router["post"]>[1]>[0], userId: string) => string) =>
    r.post(`/admin/members/:id${path}`, requireCap(cap), (ctx) => attempt(ctx, `/admin/members/${ctx.params.id}`, () => {
      if (!getUser(ctx.params.id)) throw new Error("Member not found.");
      return fn(ctx, ctx.params.id);
    }));

  memberAction("/note", "members.read", (ctx, id) => {
    if (!ctx.user!.caps.has("members.write") && !ctx.user!.caps.has("moderation.review")) throw new Error("Not permitted.");
    insert("moderation_notes", { id: newId("mnt"), subject_user_id: id, author_id: ctx.user!.id, body: ctx.str("body", 2000), created_at: clock.iso() });
    audit(ctx.user!.id, "member.note_added", { type: "user", id });
    return "Note added.";
  });
  memberAction("/verify-badge", "members.write", (ctx, id) => {
    run("UPDATE user_profiles SET verified_badge = 1 - verified_badge WHERE user_id = ?", id);
    audit(ctx.user!.id, "member.badge_toggled", { type: "user", id });
    return "Badge updated.";
  });
  memberAction("/verify-email", "members.write", (ctx, id) => {
    run("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?", clock.iso(), id);
    audit(ctx.user!.id, "member.email_verified_manually", { type: "user", id });
    return "Email marked verified.";
  });
  memberAction("/sessions", "members.write", (ctx, id) => {
    revokeAllSessions(id);
    audit(ctx.user!.id, "member.sessions_revoked", { type: "user", id });
    return "Signed out everywhere.";
  });
  memberAction("/sanction", "sanctions.write", (ctx, id) => {
    const type = ctx.str("type") as "warning" | "mute" | "suspension" | "ban";
    if (!["warning", "mute", "suspension", "ban"].includes(type)) throw new Error("Unknown sanction.");
    if (id === ctx.user!.id) throw new Error("You can't sanction yourself.");
    if (!ctx.str("reason")) throw new Error("A reason is required.");
    applySanction({ userId: id, type, minutes: ctx.intOrNull("minutes"), reason: ctx.str("reason", 500), actorId: ctx.user!.id });
    return `${type} applied.`;
  });
  r.post("/admin/members/:id/sanctions/:sid/revoke", requireCap("sanctions.write"), (ctx) => attempt(ctx, `/admin/members/${ctx.params.id}`, () => { revokeSanction(ctx.params.sid, ctx.user!.id); return "Sanction lifted."; }));
  r.post("/admin/members/:id/terminate/:sid", requireCap("grants.write"), (ctx) => attempt(ctx, `/admin/members/${ctx.params.id}`, () => {
    if (!ctx.str("reason")) throw new Error("A reason is required.");
    terminateNow(ctx.params.sid, ctx.user!.id, ctx.str("reason", 300));
    return "Membership ended.";
  }));
  memberAction("/grant", "grants.write", (ctx, id) => {
    if (!ctx.str("reason")) throw new Error("A reason is required.");
    grantComplimentary(id, ctx.str("plan_id", 60), Math.max(1, Math.min(3650, ctx.int("days", 30))), ctx.user!.id, ctx.str("reason", 300));
    return "Membership granted.";
  });
  memberAction("/erase", "members.erase", (ctx, id) => {
    if (id === ctx.user!.id) throw new Error("You can't erase your own account here.");
    if (one("SELECT 1 FROM user_roles WHERE user_id = ? AND role_key = 'super_admin'", id)) throw new Error("Remove super admin role before erasing.");
    eraseUser(id, ctx.user!.id);
    return "Member erased.";
  });

  void parseMoney; void requestRefund;
}
