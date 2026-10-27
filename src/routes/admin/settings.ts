import { config, erpUrl, runtime, siteUrl } from "../../config.ts";
import { all, insert, one, run, tx } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDate, fmtDateTime } from "../../lib/format.ts";
import { HttpError, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { randomToken } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { invalidateEntitlements } from "../../domain/entitlements.ts";
import { sendEmail } from "../../domain/notify.ts";
import { ALL_CAPS, CAPABILITIES, invalidateStaffAccess, SENSITIVE_CAPS } from "../../domain/permissions.ts";
import { allSettings, clearSettingsCache, featureFlags, setSetting, SETTING_DEFAULTS, type SettingKey } from "../../domain/settings.ts";
import { createUser, findUserByEmail } from "../../domain/users.ts";
import { connectedClients } from "../../realtime/hub.ts";
import { checkbox, csrf, field, pill, postButton, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt } from "./kit.ts";

const setTabs = (active: string) => tabs([
  { href: "/admin/settings", label: "Policies", active: active === "general" },
  { href: "/admin/settings/staff", label: "Staff", active: active === "staff" },
  { href: "/admin/settings/roles", label: "Roles & permissions", active: active === "roles" },
  { href: "/admin/settings/integrations", label: "Integrations", active: active === "integrations" },
  { href: "/admin/audit", label: "Audit trail", active: false },
]);

const CAP_GROUPS: [string, string[]][] = [
  ["Overview & site", ["overview.read", "site.write", "site.publish", "media.write"]],
  ["Plans & billing", ["plans.read", "plans.write", "coupons.write", "grants.write"]],
  ["Members", ["members.read", "members.write", "members.export", "members.erase", "members.impersonate"]],
  ["Community & safety", ["community.write", "chats.moderate", "moderation.review", "sanctions.write", "keyword_rules.write"]],
  ["Content & engagement", ["content.write", "content.publish", "newsletter.send", "engagement.send"]],
  ["Events", ["events.write", "events.checkin"]],
  ["Commerce", ["commerce.write", "partner.own", "orders.fulfill"]],
  ["Finance & accounting", ["finance.read", "refunds.request", "refunds.approve", "accounting.read", "accounting.write", "expenses.submit", "expenses.approve"]],
  ["People & HR", ["hr.read", "hr.write", "leave.approve", "payroll.run"]],
  ["Support", ["support.read", "support.write"]],
  ["Platform", ["staff.manage", "settings.write", "audit.read"]],
];

export function registerAdminSettings(r: Router) {
  r.get("/admin/settings", requireCap("settings.write", "staff.manage", "audit.read"), (ctx) => {
    if (!ctx.user!.caps.has("settings.write")) return ctx.redirect(ctx.user!.caps.has("staff.manage") ? "/admin/settings/staff" : "/admin/audit");
    const s = allSettings();
    adminView(ctx, "settings", "Settings", html`${setTabs("general")}
<form class="form-shell wide" method="post" action="/admin/settings">${csrf(ctx)}
  <fieldset><legend>Membership & payments</legend><div class="form-grid">
    ${field({ label: "Grace period after a failed renewal (days)", name: "past_due_grace_days", type: "number", min: 0, max: 30, value: s.past_due_grace_days })}
    ${field({ label: "During a payment dispute", name: "dispute_policy", type: "select", value: s.dispute_policy, options: [["suspend", "Pause benefits until resolved"], ["keep", "Keep benefits"]] })}
    ${field({ label: "Legal entity", name: "legal_entity", value: s.legal_entity })}${field({ label: "GSTIN", name: "gst_number", value: s.gst_number })}
  </div></fieldset>
  <fieldset><legend>Community safety</legend><div class="form-grid">
    ${field({ label: "Messages per member per 10 seconds", name: "message_rate_per_10s", type: "number", min: 1, max: 60, value: s.message_rate_per_10s })}
    ${field({ label: "Blocked messages before an automatic mute (24h)", name: "auto_mute_after_blocks", type: "number", min: 1, value: s.auto_mute_after_blocks })}
    ${field({ label: "Automatic mute length (minutes, doubles on repeat)", name: "auto_mute_minutes", type: "number", min: 1, value: s.auto_mute_minutes })}
  </div>${checkbox("directory_enabled", "Member directory open", s.directory_enabled)}</fieldset>
  <fieldset><legend>Security & privacy</legend>${checkbox("require_staff_mfa", "Require two-step verification for all staff", s.require_staff_mfa, { hint: config.isProd ? "Always on in production." : "Recommended. Staff without MFA will be asked to enrol." })}
    <div class="form-grid">${field({ label: "Retain closed accounts' data for (days)", name: "data_retention_days", type: "number", min: 30, value: s.data_retention_days })}${field({ label: "Care email", name: "support_email", type: "email", value: s.support_email })}</div></fieldset>
  <div class="form-actions"><button class="btn primary" type="submit">Save policies</button></div></form>
<section class="panel"><h2>Feature flags</h2><p class="hint">Phase-5 capabilities ship dark and are switched on here.</p>${table(["Flag", "Description", "State", ""], featureFlags().map((f) => [html`<code>${f.key}</code>`, f.description, f.enabled ? pill("On", "ok") : pill("Off"), postButton(ctx, `/admin/settings/flags/${f.key}`, f.enabled ? "Turn off" : "Turn on", { className: "btn small ghost" })]))}</section>`,
    { sub: "Operational policy. Every change is recorded in the audit trail." });
  });

  r.post("/admin/settings", requireCap("settings.write"), (ctx) => attempt(ctx, "/admin/settings", () => {
    const before = allSettings();
    const num = (k: SettingKey, min: number, max: number) => setSetting(k, Math.min(max, Math.max(min, ctx.int(k, SETTING_DEFAULTS[k] as number))) as never, ctx.user!.id);
    num("past_due_grace_days", 0, 30); num("message_rate_per_10s", 1, 60); num("auto_mute_after_blocks", 1, 50); num("auto_mute_minutes", 1, 1440); num("data_retention_days", 30, 3650);
    setSetting("dispute_policy", ctx.str("dispute_policy") === "keep" ? "keep" : "suspend", ctx.user!.id);
    setSetting("directory_enabled", ctx.bool("directory_enabled"), ctx.user!.id);
    setSetting("require_staff_mfa", config.isProd || ctx.bool("require_staff_mfa"), ctx.user!.id);
    setSetting("legal_entity", ctx.str("legal_entity", 120) || SETTING_DEFAULTS.legal_entity, ctx.user!.id);
    setSetting("gst_number", ctx.str("gst_number", 20), ctx.user!.id);
    setSetting("support_email", ctx.str("support_email", 120) || SETTING_DEFAULTS.support_email, ctx.user!.id);
    audit(ctx.user!.id, "settings.updated", { type: "settings" }, { before, after: allSettings() });
    clearSettingsCache();
    invalidateEntitlements(null);
    return "Policies saved.";
  }));

  r.post("/admin/settings/flags/:key", requireCap("settings.write"), (ctx) => attempt(ctx, "/admin/settings", () => {
    run("UPDATE feature_flags SET enabled = 1 - enabled, updated_at = ? WHERE key = ?", clock.iso(), ctx.params.key);
    audit(ctx.user!.id, "flag.toggled", { type: "feature_flag", id: ctx.params.key });
    return "Flag updated.";
  }));

  r.get("/admin/settings/integrations", requireCap("settings.write"), (ctx) => {
    const rp = config.razorpay;
    const lastEvent = one<{ received_at: string; type: string }>("SELECT received_at, type FROM provider_events ORDER BY received_at DESC LIMIT 1");
    const outbox = one<{ n: number }>("SELECT COUNT(*) AS n FROM email_outbox WHERE created_at > ?", new Date(clock.ms() - 86_400_000).toISOString())?.n ?? 0;
    adminView(ctx, "settings", "Integrations", html`${setTabs("integrations")}
<div class="dash-grid">
  <section class="panel"><h2>Payments</h2><ul class="detail-list"><li><span>Active gateway</span>${config.paymentProvider === "mock" ? html`KUHU Pay Sandbox ${pill("test mode", "warn")}` : html`Razorpay ${rp.keyId ? pill("configured", "ok") : pill("missing keys", "bad")}`}</li>
    <li><span>Webhook endpoint</span><code>${runtime.baseUrl}/webhooks/payments/${config.paymentProvider}</code></li><li><span>Signature secret</span>${(config.paymentProvider === "mock" ? config.mockWebhookSecret : rp.webhookSecret) ? pill("set", "ok") : pill("missing", "bad")}</li>
    <li><span>Last event</span>${lastEvent ? `${lastEvent.type} · ${fmtDateTime(lastEvent.received_at)}` : "None yet"}</li></ul>
    <p class="hint">Set PAYMENT_PROVIDER, RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET in the environment. Secrets are never stored in the database.</p></section>
  <section class="panel"><h2>Email</h2><ul class="detail-list"><li><span>Delivery</span>Outbox ${config.devTools ? html`· <a href="${siteUrl("/dev/mailbox")}" target="_blank" rel="noopener">dev mailbox</a>` : ""}</li><li><span>Sent in 24h</span>${outbox}</li></ul><p class="hint">Connect a transactional provider (SES, Postmark…) in <code>sendEmail()</code>.</p></section>
  <section class="panel"><h2>Realtime</h2><ul class="detail-list"><li><span>Connected sockets</span>${connectedClients()}</li><li><span>Transport</span>Authenticated WebSocket at <code>/ws</code></li></ul></section>
  <section class="panel"><h2>Environment</h2><ul class="detail-list"><li><span>Mode</span>${config.env}</li><li><span>Database</span><code>${config.dbFile === ":memory:" ? "memory" : config.dbFile.split(/[\\/]/).slice(-2).join("/")}</code></li><li><span>App secret</span>${process.env.APP_SECRET ? pill("set", "ok") : pill("development default", "warn")}</li></ul></section>
</div>`);
  });

  // ---------------- staff ----------------
  r.get("/admin/settings/staff", requireCap("staff.manage"), (ctx) => {
    const roles = all<{ key: string; label: string }>("SELECT key, label FROM staff_roles ORDER BY system DESC, label");
    const staff = all<{ user_id: string; email: string; display_name: string; mfa_enabled_at: string | null; last_login_at: string | null; roles: string }>(
      `SELECT u.id AS user_id, u.email, p.display_name, u.mfa_enabled_at, u.last_login_at, GROUP_CONCAT(ur.role_key, ',') AS roles FROM user_roles ur JOIN users u ON u.id = ur.user_id JOIN user_profiles p ON p.user_id = u.id GROUP BY u.id ORDER BY p.display_name`);
    const label = Object.fromEntries(roles.map((x) => [x.key, x.label]));
    adminView(ctx, "settings", "Staff", html`${setTabs("staff")}
${table(["Person", "Roles", "MFA", "Last sign-in", "Change roles"], staff.map((s) => [html`<a href="/admin/members/${s.user_id}">${s.display_name}</a><span class="hint">${s.email}</span>`, s.roles.split(",").map((k) => pill(label[k] ?? k, "info")),
      s.mfa_enabled_at ? pill("On", "ok") : pill("Off", "warn"), fmtDate(s.last_login_at),
      html`<form method="post" action="/admin/settings/staff/${s.user_id}" class="role-form">${csrf(ctx)}<div class="chip-checks">${roles.map((rl) => html`<label class="chip-check"><input type="checkbox" name="roles" value="${rl.key}" ${s.roles.split(",").includes(rl.key) ? raw("checked") : ""}><span>${rl.label}</span></label>`)}</div><button class="btn small" type="submit">Save</button></form>`]))}
<form class="panel" method="post" action="/admin/settings/staff">${csrf(ctx)}<h2>Add a staff member</h2><p class="hint">Use an existing KUHU account, or we'll create one and email a password-setup link.</p><div class="form-grid">
  ${field({ label: "Email", name: "email", type: "email", required: true })}${field({ label: "Name (for new accounts)", name: "name" })}
  <div class="field full"><span class="label">Roles</span><div class="chip-checks">${roles.map((rl) => html`<label class="chip-check"><input type="checkbox" name="roles" value="${rl.key}"><span>${rl.label}</span></label>`)}</div></div>
</div><div class="form-actions"><button class="btn primary small" type="submit">Add staff member</button></div></form>`, { sub: "Staff roles authorise management; they never grant member benefits." });
  });

  const assign = (userId: string, roles: string[], actorId: string) => {
    const valid = new Set(all<{ key: string }>("SELECT key FROM staff_roles").map((x) => x.key));
    const next = roles.filter((x) => valid.has(x));
    const before = all<{ role_key: string }>("SELECT role_key FROM user_roles WHERE user_id = ?", userId).map((x) => x.role_key);
    if (before.includes("super_admin") && !next.includes("super_admin") && (one<{ n: number }>("SELECT COUNT(*) AS n FROM user_roles WHERE role_key = 'super_admin'")?.n ?? 0) <= 1) throw new Error("KUHU must always have at least one Super Admin.");
    if (userId === actorId && before.includes("super_admin") && !next.includes("super_admin")) throw new Error("You can't remove your own Super Admin role.");
    tx(() => {
      run("DELETE FROM user_roles WHERE user_id = ?", userId);
      for (const k of next) insert("user_roles", { user_id: userId, role_key: k, granted_by: actorId, created_at: clock.iso() });
      audit(actorId, "staff.roles_changed", { type: "user", id: userId }, { before, after: next });
    });
    invalidateStaffAccess(userId);
  };

  r.post("/admin/settings/staff", requireCap("staff.manage"), (ctx) => attempt(ctx, "/admin/settings/staff", () => {
    const email = ctx.str("email", 200).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email.");
    if (!ctx.arr("roles").length) throw new Error("Choose at least one role.");
    let user = findUserByEmail(email);
    if (!user) {
      user = createUser({ email, password: randomToken(24), displayName: ctx.str("name", 60) || email.split("@")[0], verified: true, source: "staff_invite" });
      run("UPDATE user_profiles SET onboarded_at = NULL WHERE user_id = ?", user.id);
      sendEmail(email, "You've been invited to the KUHU command center", `You've been added to KUHU staff. Set your password here: ${runtime.baseUrl}/forgot\n\nThen sign in to the ERP at ${erpUrl("/login")}. You'll be asked to set up two-step verification on first sign-in.`, "staff_invite");
    }
    assign(user.id, [...new Set([...all<{ role_key: string }>("SELECT role_key FROM user_roles WHERE user_id = ?", user.id).map((x) => x.role_key), ...ctx.arr("roles")])], ctx.user!.id);
    return `${email} is now staff.`;
  }));

  r.post("/admin/settings/staff/:id", requireCap("staff.manage"), (ctx) => attempt(ctx, "/admin/settings/staff", () => { assign(ctx.params.id, ctx.arr("roles"), ctx.user!.id); return "Roles updated."; }));

  // ---------------- roles & capability matrix ----------------
  r.get("/admin/settings/roles", requireCap("staff.manage"), (ctx) => {
    const roles = all<{ key: string; label: string; description: string; system: number; members: number }>("SELECT r.*, (SELECT COUNT(*) FROM user_roles u WHERE u.role_key = r.key) AS members FROM staff_roles r ORDER BY system DESC, label");
    const perms = new Set(all<{ role_key: string; capability: string }>("SELECT * FROM role_permissions").map((p) => `${p.role_key}:${p.capability}`));
    adminView(ctx, "settings", "Roles & permissions", html`${setTabs("roles")}
<form method="post" action="/admin/settings/roles/matrix">${csrf(ctx)}
<div class="table-wrap matrix-scroll"><table class="data-table cap-matrix"><thead><tr><th scope="col">Capability</th>${roles.map((rl) => html`<th scope="col"><span class="vert">${rl.label}</span><span class="hint">${rl.members} people</span></th>`)}</tr></thead><tbody>
${CAP_GROUPS.map(([group, caps]) => html`<tr class="group-row"><th colspan="${roles.length + 1}">${group}</th></tr>${caps.map((c) => html`<tr><th scope="row"><code>${c}</code>${SENSITIVE_CAPS.has(c as never) ? html` ${pill("MFA", "warn")}` : ""}<span class="hint">${CAPABILITIES[c as keyof typeof CAPABILITIES]}</span></th>
  ${roles.map((rl) => html`<td><label class="matrix-check"><input type="checkbox" name="perm" value="${rl.key}:${c}" ${perms.has(`${rl.key}:${c}`) ? raw("checked") : ""} ${rl.key === "super_admin" ? raw("disabled") : ""} aria-label="${rl.label}: ${c}"><span aria-hidden="true"></span></label></td>`)}</tr>`)}`)}
</tbody></table></div>
<div class="form-actions"><span class="hint">Super Admin always holds every capability. Capabilities marked MFA require a verified two-step session.</span><button class="btn primary" type="submit" data-confirm="Save permission changes for all roles?">Save matrix</button></div></form>
<div class="dash-grid">
  <section class="panel"><h2>Roles</h2>${table(["Role", "Description", "People", ""], roles.map((rl) => [html`<strong>${rl.label}</strong><span class="hint">${rl.key}${rl.system ? " · built-in" : " · custom"}</span>`, rl.description, rl.members, rl.system || rl.members ? "" : postButton(ctx, `/admin/settings/roles/${rl.key}/delete`, "Delete", { className: "btn small ghost", confirm: "Delete this role?" })]))}</section>
  <form class="panel" method="post" action="/admin/settings/roles">${csrf(ctx)}<h2>Create a custom role</h2><div class="form-grid">
    ${field({ label: "Name", name: "label", required: true, placeholder: "e.g. Events Assistant" })}${field({ label: "Start from", name: "clone", type: "select", options: [["", "No capabilities"], ...roles.filter((x) => x.key !== "super_admin").map((x) => [x.key, x.label] as [string, string])] })}
    ${field({ label: "Description", name: "description", full: true })}</div><div class="form-actions"><button class="btn small primary" type="submit">Create role</button></div></form>
</div>`, { sub: "Who can do what. Roles authorise management actions; plan entitlements authorise member features — the two never mix." });
  });

  r.post("/admin/settings/roles/matrix", requireCap("staff.manage"), (ctx) => attempt(ctx, "/admin/settings/roles", () => {
    const wanted = new Set(ctx.arr("perm").filter((p) => { const [role, cap] = p.split(":"); return role !== "super_admin" && ALL_CAPS.includes(cap as never); }));
    const before = all<{ role_key: string; capability: string }>("SELECT * FROM role_permissions WHERE role_key != 'super_admin'").map((p) => `${p.role_key}:${p.capability}`);
    const roles = new Set(all<{ key: string }>("SELECT key FROM staff_roles WHERE key != 'super_admin'").map((x) => x.key));
    const mine = all<{ role_key: string }>("SELECT role_key FROM user_roles WHERE user_id = ?", ctx.user!.id).map((x) => x.role_key);
    if (!mine.includes("super_admin") && mine.some((rk) => before.includes(`${rk}:staff.manage`) && !wanted.has(`${rk}:staff.manage`))) throw new Error("You can't remove staff.manage from your own role.");
    tx(() => {
      run("DELETE FROM role_permissions WHERE role_key != 'super_admin'");
      for (const p of wanted) { const [role, cap] = p.split(":"); if (roles.has(role)) insert("role_permissions", { role_key: role, capability: cap }); }
      const added = [...wanted].filter((p) => !before.includes(p)), removed = before.filter((p) => !wanted.has(p));
      audit(ctx.user!.id, "roles.matrix_updated", { type: "roles" }, { meta: { added, removed } });
    });
    invalidateStaffAccess();
    return "Permissions saved. Changes apply immediately.";
  }));

  r.post("/admin/settings/roles", requireCap("staff.manage"), (ctx) => attempt(ctx, "/admin/settings/roles", () => {
    const label = ctx.str("label", 60);
    const key = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40);
    if (!key) throw new Error("A name is required.");
    if (one("SELECT 1 FROM staff_roles WHERE key = ?", key)) throw new Error("A role with that name exists.");
    tx(() => {
      insert("staff_roles", { key, label, description: ctx.str("description", 200), system: 0 });
      const clone = ctx.str("clone", 40);
      if (clone && clone !== "super_admin") run("INSERT INTO role_permissions (role_key, capability) SELECT ?, capability FROM role_permissions WHERE role_key = ?", key, clone);
      audit(ctx.user!.id, "roles.created", { type: "role", id: key }, { meta: { clone } });
    });
    return `Role "${label}" created. Tick its capabilities in the matrix.`;
  }));

  r.post("/admin/settings/roles/:key/delete", requireCap("staff.manage"), (ctx) => attempt(ctx, "/admin/settings/roles", () => {
    const role = one<{ system: number }>("SELECT system FROM staff_roles WHERE key = ?", ctx.params.key);
    if (!role) throw new HttpError(404, "Role not found.");
    if (role.system) throw new Error("Built-in roles can't be deleted.");
    if (one("SELECT 1 FROM user_roles WHERE role_key = ?", ctx.params.key)) throw new Error("Remove everyone from this role first.");
    run("DELETE FROM staff_roles WHERE key = ?", ctx.params.key);
    audit(ctx.user!.id, "roles.deleted", { type: "role", id: ctx.params.key });
    return "Role deleted.";
  }));
}
