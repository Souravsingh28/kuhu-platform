import { all, insert, one, parseJson, run, update } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDateTime, relative } from "../../lib/format.ts";
import { HttpError, type Router } from "../../lib/http.ts";
import { html } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import {
  applySanction, decideAppeal, evaluateText, invalidateRules, regexProblem, resolveReport, revokeSanction, setContentStatus, type KeywordRule,
} from "../../domain/moderation.ts";
import { notify } from "../../domain/notify.ts";
import { checkbox, csrf, field, pill, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { siteUrl } from "../../config.ts";
import { adminView, attempt } from "./kit.ts";

const modTabs = (active: string) => {
  const c = one<{ r: number; a: number }>("SELECT (SELECT COUNT(*) FROM reports WHERE status = 'open') AS r, (SELECT COUNT(*) FROM appeals WHERE status = 'open') AS a")!;
  return tabs([
    { href: "/admin/moderation", label: "Review queue", active: active === "queue", count: c.r },
    { href: "/admin/moderation/appeals", label: "Appeals", active: active === "appeals", count: c.a },
    { href: "/admin/moderation/sanctions", label: "Sanctions", active: active === "sanctions" },
    { href: "/admin/moderation/rules", label: "Keyword rules", active: active === "rules" },
    { href: "/admin/moderation/history", label: "Resolved", active: active === "history" },
  ]);
};

interface ReportRow { id: string; reporter_id: string | null; target_type: string; target_id: string; target_user_id: string | null; reason: string; details: string; evidence: string; source: string; status: string; resolution: string; resolved_at: string | null; created_at: string; target_name: string | null; reporter_name: string | null }
const REPORT_SELECT = `SELECT r.*, t.display_name AS target_name, rp.display_name AS reporter_name FROM reports r LEFT JOIN user_profiles t ON t.user_id = r.target_user_id LEFT JOIN user_profiles rp ON rp.user_id = r.reporter_id`;

function snippet(r: ReportRow) {
  const e = parseJson<{ message?: { body: string }; post?: { body: string }; profile?: { display_name: string } }>(r.evidence, {});
  return (e.message?.body ?? e.post?.body ?? e.profile?.display_name ?? "").slice(0, 140);
}

export function registerAdminModeration(r: Router) {
  r.get("/admin/moderation", requireCap("moderation.review", "keyword_rules.write", "sanctions.write"), (ctx) => {
    if (!ctx.user!.caps.has("moderation.review")) return ctx.redirect("/admin/moderation/rules");
    const source = ctx.query.get("source") ?? "";
    const rows = all<ReportRow>(`${REPORT_SELECT} WHERE r.status = 'open' ${source ? "AND r.source = ?" : ""} ORDER BY r.created_at LIMIT 200`, ...(source ? [source] : []));
    adminView(ctx, "moderation", "Moderation", html`${modTabs("queue")}
<div class="filter-row spaced">${[["", "All"], ["member", "Member reports"], ["filter", "Held by filter"], ["staff", "Staff"]].map(([v, l]) => html`<a class="filter-chip ${source === v ? "active" : ""}" href="/admin/moderation${v ? `?source=${v}` : ""}">${l}</a>`)}</div>
${table(["Reported", "Content", "Reason", "From", "Age", ""], rows.map((x) => [
      html`${x.target_type}<span class="hint">${x.target_name ?? "—"}</span>`, html`<span class="snippet">“${snippet(x)}”</span>`, html`${x.reason}${x.details ? html`<span class="hint">${x.details.slice(0, 80)}</span>` : ""}`,
      x.source === "filter" ? pill("Filter", "warn") : x.reporter_name ?? "Member", relative(x.created_at, clock.ms()), html`<a class="btn small" href="/admin/moderation/reports/${x.id}">Review</a>`,
    ]), { empty: "The queue is clear. Thank you." })}`, { sub: "Filters assist; people decide. Every action is audited and appealable." });
  });

  r.get("/admin/moderation/history", requireCap("moderation.review"), (ctx) => {
    const rows = all<ReportRow>(`${REPORT_SELECT} WHERE r.status != 'open' ORDER BY r.resolved_at DESC LIMIT 100`);
    adminView(ctx, "moderation", "Resolved reports", html`${modTabs("history")}
${table(["Content", "Reason", "Outcome", "Resolution", "When", ""], rows.map((x) => [html`“${snippet(x)}”`, x.reason, statusPill(x.status), x.resolution, fmtDateTime(x.resolved_at), html`<a href="/admin/moderation/reports/${x.id}">View</a>`]))}`);
  });

  r.get("/admin/moderation/reports/:id", requireCap("moderation.review"), (ctx) => {
    const x = one<ReportRow>(`${REPORT_SELECT} WHERE r.id = ?`, ctx.params.id);
    if (!x) throw new HttpError(404, "Report not found.");
    const ev = parseJson<{ captured_at?: string; message?: { id: string; body: string; status: string; created_at: string }; room?: { name: string; slug: string }; context?: { id: string; display_name: string; body: string; created_at: string }[]; post?: { body: string; created_at: string }; profile?: { display_name: string; bio: string } }>(x.evidence, {});
    const current = x.target_type === "message" ? one<{ status: string; body: string; moderation: string | null }>("SELECT status, body, moderation FROM messages WHERE id = ?", x.target_id) : x.target_type === "post" ? one<{ status: string; body: string; moderation: string | null }>("SELECT status, body, moderation FROM posts WHERE id = ?", x.target_id) : undefined;
    const original = parseJson<{ original?: string; rules?: string[] }>(current?.moderation, {});
    const history = x.target_user_id ? one<{ s: number; r: number }>("SELECT (SELECT COUNT(*) FROM sanctions WHERE user_id = ?) AS s, (SELECT COUNT(*) FROM reports WHERE target_user_id = ? AND status = 'actioned') AS r", x.target_user_id, x.target_user_id) : undefined;
    adminView(ctx, "moderation", "Review report", html`${modTabs("queue")}
<div class="split">
  <section class="panel"><h2>Evidence <span class="hint inline">captured ${fmtDateTime(ev.captured_at ?? x.created_at)}</span></h2>
    ${ev.room ? html`<p class="hint">Room: <a href="${siteUrl(`/rooms/${ev.room.slug}`)}" target="_blank" rel="noopener">${ev.room.name}</a></p>` : ""}
    ${ev.context?.length ? html`<div class="evidence-log">${ev.context.map((m) => html`<div class="evidence-msg ${m.id === x.target_id ? "is-target" : ""}"><strong>${m.display_name}</strong> <span class="hint inline">${fmtDateTime(m.created_at)}</span><p>${m.body}</p></div>`)}</div>`
      : ev.post ? html`<blockquote class="evidence-msg is-target">${ev.post.body}</blockquote>` : ev.profile ? html`<p><strong>${ev.profile.display_name}</strong></p><p>${ev.profile.bio}</p>` : html`<p class="hint">No snapshot.</p>`}
    ${original.original ? html`<p class="hint">Original before masking: “${original.original}”</p>` : ""}
    ${original.rules?.length ? html`<p class="hint">Matched rules: ${original.rules.join(", ")}</p>` : ""}
    <ul class="detail-list"><li><span>Current state</span>${current ? statusPill(current.status) : "—"}</li><li><span>Reported by</span>${x.source === "filter" ? "Keyword filter" : x.reporter_name ?? "Member"} — ${x.reason}</li>${x.details ? html`<li><span>Details</span>${x.details}</li>` : ""}
      <li><span>Author</span>${x.target_user_id ? html`<a href="/admin/members/${x.target_user_id}">${x.target_name}</a> · ${history?.s ?? 0} prior sanctions, ${history?.r ?? 0} actioned reports` : "—"}</li></ul>
  </section>
  ${x.status === "open" ? html`<form class="panel" method="post" action="/admin/moderation/reports/${x.id}">${csrf(ctx)}<h2>Decision</h2>
    ${field({ label: "Content", name: "content", type: "select", options: x.target_type === "user" ? [["keep", "No content action"]] : [["keep", current?.status === "pending_review" ? "Approve & publish" : "Leave as is"], ["remove", "Remove content"]] })}
    ${ctx.user!.caps.has("sanctions.write") && x.target_user_id ? html`${field({ label: "Sanction", name: "sanction", type: "select", options: [["none", "None"], ["warning", "Warning"], ["mute", "Mute"], ["suspension", "Suspend community access"], ["ban", "Ban account"]] })}${field({ label: "Duration (minutes, blank = indefinite)", name: "minutes", type: "number", min: 1, value: 60 })}` : ""}
    ${field({ label: "Note (shared with the member if sanctioned)", name: "note", type: "textarea", rows: 3, required: true })}
    <div class="form-actions"><button class="btn ghost" name="outcome" value="dismissed" type="submit">Dismiss report</button><button class="btn primary" name="outcome" value="actioned" type="submit">Apply decision</button></div></form>`
      : html`<section class="panel"><h2>Resolved</h2><p>${statusPill(x.status)} ${x.resolution}</p><p class="hint">${fmtDateTime(x.resolved_at)}</p></section>`}
</div>`);
  });

  r.post("/admin/moderation/reports/:id", requireCap("moderation.review"), (ctx) => attempt(ctx, "/admin/moderation", () => {
    const x = one<ReportRow>(`${REPORT_SELECT} WHERE r.id = ?`, ctx.params.id);
    if (!x || x.status !== "open") throw new Error("This report has already been handled.");
    const outcome = ctx.str("outcome") === "dismissed" ? "dismissed" : "actioned";
    const note = ctx.str("note", 1000) || (outcome === "dismissed" ? "No violation found." : "Action taken.");
    if (x.target_type !== "user") {
      const content = ctx.str("content");
      if (content === "remove") setContentStatus(x.target_type, x.target_id, "removed");
      else if (outcome === "actioned" || x.source === "filter") {
        const status = x.target_type === "message" ? one<{ status: string }>("SELECT status FROM messages WHERE id = ?", x.target_id)?.status : one<{ status: string }>("SELECT status FROM posts WHERE id = ?", x.target_id)?.status;
        if (status === "pending_review") setContentStatus(x.target_type, x.target_id, "visible");
      }
    }
    const sanction = ctx.str("sanction");
    if (outcome === "actioned" && x.target_user_id && ["warning", "mute", "suspension", "ban"].includes(sanction) && ctx.user!.caps.has("sanctions.write")) {
      applySanction({ userId: x.target_user_id, type: sanction as "warning", minutes: ctx.intOrNull("minutes"), reason: note, actorId: ctx.user!.id, reportId: x.id });
    }
    resolveReport(x.id, ctx.user!.id, outcome, note);
    if (x.reporter_id) notify(x.reporter_id, { type: "moderation", title: "Your report was reviewed", body: outcome === "actioned" ? "Thank you — a moderator has taken action." : "Thank you — a moderator reviewed it and found no violation.", link: "/notifications" });
    return outcome === "actioned" ? "Decision applied." : "Report dismissed.";
  }));

  // ---- appeals ----
  r.get("/admin/moderation/appeals", requireCap("moderation.review"), (ctx) => {
    const rows = all<{ id: string; user_id: string; body: string; status: string; created_at: string; display_name: string; sanction_id: string | null; type: string | null; reason: string | null; created_by: string | null; ev_action: string | null; snippet: string | null }>(
      `SELECT a.*, p.display_name, s.type, s.reason, s.created_by, m.action AS ev_action, m.snippet FROM appeals a JOIN user_profiles p ON p.user_id = a.user_id
         LEFT JOIN sanctions s ON s.id = a.sanction_id LEFT JOIN moderation_events m ON m.id = a.moderation_event_id ORDER BY a.status = 'open' DESC, a.created_at DESC LIMIT 100`);
    adminView(ctx, "moderation", "Appeals", html`${modTabs("appeals")}
${rows.length ? rows.map((a) => html`<article class="panel appeal-card"><div class="row-between"><div><strong><a href="/admin/members/${a.user_id}">${a.display_name}</a></strong> <span class="hint inline">${fmtDateTime(a.created_at)}</span></div>${statusPill(a.status)}</div>
  <p class="hint">${a.sanction_id ? `Appealing ${a.type}: ${a.reason}` : `Appealing filter decision (${a.ev_action}): “${a.snippet?.slice(0, 160)}”`}</p><blockquote>${a.body}</blockquote>
  ${a.status === "open" ? (a.created_by === ctx.user!.id ? html`<p class="notice">You made the original decision — another moderator should review this appeal.</p>` : html`<form method="post" action="/admin/moderation/appeals/${a.id}" class="form-grid">${csrf(ctx)}${field({ label: "Note to member", name: "note", full: true })}<div class="form-actions full"><button class="btn ghost" name="outcome" value="upheld" type="submit">Uphold decision</button><button class="btn primary" name="outcome" value="overturned" type="submit">Overturn</button></div></form>`) : ""}
</article>`) : html`<p class="empty-state">No appeals.</p>`}`, { sub: "A different moderator reviews each appeal. Overturning lifts the sanction or restores the content." });
  });

  r.post("/admin/moderation/appeals/:id", requireCap("moderation.review"), (ctx) => attempt(ctx, "/admin/moderation/appeals", () => {
    decideAppeal(ctx.params.id, ctx.user!.id, ctx.str("outcome") === "overturned" ? "overturned" : "upheld", ctx.str("note", 1000));
    return "Appeal decided.";
  }));

  // ---- sanctions ----
  r.get("/admin/moderation/sanctions", requireCap("sanctions.write", "moderation.review"), (ctx) => {
    const rows = all<{ id: string; user_id: string; type: string; scope: string; reason: string; expires_at: string | null; created_at: string; display_name: string; by: string | null }>(
      "SELECT s.*, p.display_name, b.display_name AS by FROM sanctions s JOIN user_profiles p ON p.user_id = s.user_id LEFT JOIN user_profiles b ON b.user_id = s.created_by WHERE s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?) AND s.type != 'warning' ORDER BY s.created_at DESC", clock.iso());
    adminView(ctx, "moderation", "Active sanctions", html`${modTabs("sanctions")}
${table(["Member", "Type", "Reason", "Until", "By", ""], rows.map((s) => [html`<a href="/admin/members/${s.user_id}">${s.display_name}</a>`, html`${s.type}<span class="hint">${s.scope}</span>`, s.reason, s.expires_at ? fmtDateTime(s.expires_at) : "Indefinite", s.by ?? "Automatic", ctx.user!.caps.has("sanctions.write") ? postButton(ctx, `/admin/moderation/sanctions/${s.id}/revoke`, "Lift", { className: "btn small ghost" }) : ""]), { empty: "No active sanctions." })}`,
    { sub: "Sanctions are checked on every action from the database, so they apply across devices and sockets." });
  });

  r.post("/admin/moderation/sanctions/:id/revoke", requireCap("sanctions.write"), (ctx) => attempt(ctx, "/admin/moderation/sanctions", () => { revokeSanction(ctx.params.id, ctx.user!.id); return "Sanction lifted."; }));

  // ---- keyword rules ----
  r.get("/admin/moderation/rules", requireCap("keyword_rules.write", "moderation.review"), (ctx) => {
    const rules = all<KeywordRule & { created_at: string }>("SELECT * FROM keyword_rules ORDER BY active DESC, severity DESC, label");
    const test = ctx.query.get("test") ?? "";
    const result = test ? evaluateText(test) : null;
    const canWrite = ctx.user!.caps.has("keyword_rules.write");
    const edit = ctx.query.get("edit") ? rules.find((x) => x.id === ctx.query.get("edit")) : undefined;
    adminView(ctx, "moderation", "Keyword rules", html`${modTabs("rules")}
<div class="notice">Keyword rules catch obvious problems early. They cannot understand context, images or coded language — misspellings and false positives happen, so every automated decision can be appealed.</div>
<form class="panel" method="get" action="/admin/moderation/rules"><h2>Test a message</h2>${field({ label: "Text", name: "test", type: "textarea", rows: 2, value: test, full: true })}<button class="btn small" type="submit">Test against active rules</button>
${result ? html`<div class="test-result"><p>Outcome: ${statusPill(result.action === "allow" ? "visible" : result.action === "warn" ? "pending" : "failed", result.action)}</p>${result.matches.length ? html`<p class="hint">Matched: ${result.matches.map((m) => `${m.label} (${m.action})`).join(", ")}</p><p>Masked: “${result.masked}”</p>` : html`<p class="hint">No rules matched.</p>`}</div>` : ""}</form>
${table(["Rule", "Pattern", "Match", "Severity", "Action", "Hits", ""], rules.map((x) => [html`<strong>${x.label}</strong>${x.active ? "" : pill("off")}`, html`<code>${x.pattern.slice(0, 60)}</code>`, x.match_type, x.severity, x.action === "allow" ? pill("allowlist", "ok") : x.action, x.hits,
      canWrite ? html`<a class="btn small ghost" href="/admin/moderation/rules?edit=${x.id}#rule-form">Edit</a> ${postButton(ctx, `/admin/moderation/rules/${x.id}/toggle`, x.active ? "Disable" : "Enable", { className: "btn small ghost" })}` : ""]))}
${canWrite ? html`<form class="panel" id="rule-form" method="post" action="/admin/moderation/rules${edit ? `/${edit.id}` : ""}">${csrf(ctx)}<h2>${edit ? `Edit rule: ${edit.label}` : "New rule"}</h2><div class="form-grid">
  ${field({ label: "Label", name: "label", required: true, value: edit?.label })}
  ${field({ label: "Match type", name: "match_type", type: "select", value: edit?.match_type ?? "normalized", options: [["exact", "Exact word"], ["normalized", "Normalized spelling (catches l33t, sp.a.c.i.n.g, accents)"], ["phrase", "Phrase"], ["regex", "Regular expression (limited)"]] })}
  ${field({ label: "Pattern — separate variants (incl. other languages) with |", name: "pattern", required: true, full: true, value: edit?.pattern })}
  ${field({ label: "Severity", name: "severity", type: "select", value: edit?.severity ?? "medium", options: [["low", "Low"], ["medium", "Medium"], ["high", "High"]] })}
  ${field({ label: "Action", name: "action", type: "select", value: edit?.action ?? "review", options: [["warn", "Warn (deliver with a reminder)"], ["mask", "Mask matched words"], ["review", "Hold for review"], ["block", "Block before posting"], ["mute", "Block and temporarily mute"], ["allow", "Allowlist (never match these)"]] })}
</div>${checkbox("active", "Active", edit ? Boolean(edit.active) : true)}<div class="form-actions">${edit ? html`<a class="btn ghost" href="/admin/moderation/rules">Cancel</a><button class="btn ghost" type="submit" formaction="/admin/moderation/rules/${edit.id}/delete">Delete</button>` : ""}<button class="btn primary" type="submit">Save rule</button></div></form>` : ""}`,
    { sub: "Exact words, normalized spellings, phrases, safe regex, allowlists, multilingual variants and severity-based actions." });
  });

  const saveRule = (id: string | null) => requireCap("keyword_rules.write");
  r.post("/admin/moderation/rules", saveRule(null), (ctx) => attempt(ctx, "/admin/moderation/rules", () => {
    const input = readRule(ctx);
    const id = newId("kwr");
    insert("keyword_rules", { id, ...input, hits: 0, created_by: ctx.user!.id, created_at: clock.iso(), updated_at: clock.iso() });
    audit(ctx.user!.id, "keyword_rule.created", { type: "keyword_rule", id }, { after: input });
    invalidateRules();
    return "Rule created.";
  }));
  r.post("/admin/moderation/rules/:id/toggle", requireCap("keyword_rules.write"), (ctx) => attempt(ctx, "/admin/moderation/rules", () => {
    run("UPDATE keyword_rules SET active = 1 - active, updated_at = ? WHERE id = ?", clock.iso(), ctx.params.id);
    audit(ctx.user!.id, "keyword_rule.toggled", { type: "keyword_rule", id: ctx.params.id });
    invalidateRules();
  }));
  r.post("/admin/moderation/rules/:id/delete", requireCap("keyword_rules.write"), (ctx) => attempt(ctx, "/admin/moderation/rules", () => {
    const before = one("SELECT * FROM keyword_rules WHERE id = ?", ctx.params.id);
    run("DELETE FROM keyword_rules WHERE id = ?", ctx.params.id);
    audit(ctx.user!.id, "keyword_rule.deleted", { type: "keyword_rule", id: ctx.params.id }, { before });
    invalidateRules();
    return "Rule deleted.";
  }));
  r.post("/admin/moderation/rules/:id", requireCap("keyword_rules.write"), (ctx) => attempt(ctx, "/admin/moderation/rules", () => {
    const before = one("SELECT * FROM keyword_rules WHERE id = ?", ctx.params.id);
    if (!before) throw new Error("Rule not found.");
    const input = readRule(ctx);
    update("keyword_rules", ctx.params.id, { ...input, updated_at: clock.iso() });
    audit(ctx.user!.id, "keyword_rule.updated", { type: "keyword_rule", id: ctx.params.id }, { before, after: input });
    invalidateRules();
    return "Rule saved.";
  }));
}

function readRule(ctx: Parameters<Parameters<Router["post"]>[1]>[0]) {
  const match_type = ctx.str("match_type");
  const pattern = ctx.str("pattern", 1000);
  if (!["exact", "normalized", "phrase", "regex"].includes(match_type)) throw new Error("Choose a match type.");
  if (!pattern) throw new Error("A pattern is required.");
  if (match_type === "regex") { const p = regexProblem(pattern); if (p) throw new Error(p); }
  return {
    label: ctx.str("label", 100) || pattern.slice(0, 40), pattern, match_type,
    severity: ["low", "medium", "high"].includes(ctx.str("severity")) ? ctx.str("severity") : "medium",
    action: ["warn", "mask", "block", "review", "mute", "allow"].includes(ctx.str("action")) ? ctx.str("action") : "review",
    active: ctx.bool("active") ? 1 : 0,
  };
}
