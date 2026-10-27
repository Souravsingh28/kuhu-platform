import { config, siteUrl } from "../config.ts";
import { run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { fmtDate, relative } from "../lib/format.ts";
import { HttpError, safeNext, type Router } from "../lib/http.ts";
import { html } from "../lib/html.ts";
import { hit } from "../lib/ratelimit.ts";
import { generateTotpSecret, hashPassword, passwordProblem, randomToken, verifyPassword, verifyTotp } from "../lib/security.ts";
import { audit } from "../domain/audit.ts";
import { staffAccess } from "../domain/permissions.ts";
import { getSetting, staffMfaRequired } from "../domain/settings.ts";
import { findUserByEmail, getUser, listSessions, markSessionMfa, revokeAllSessions, revokeSession, setPassword } from "../domain/users.ts";
import { erpAuthPage, erpPage } from "../views/erp.ts";
import { csrf, field, statusPill, table } from "../views/ui.ts";
import { startSession } from "./auth.ts";
import { requireUser } from "./guards.ts";

const DUMMY = hashPassword(randomToken(12));

/** Staff sign-in for the ERP. Member accounts without a staff role are refused here. */
export function registerErp(r: Router) {
  r.get("/", (ctx) => ctx.redirect(ctx.user?.isStaff ? "/admin" : "/login"));

  r.get("/login", (ctx) => {
    if (ctx.user?.isStaff) return ctx.redirect(safeNext(ctx.query.get("next"), "/admin"));
    const next = safeNext(ctx.query.get("next"), "/admin");
    ctx.html(erpAuthPage(ctx, "Sign in", html`
<h1 class="erp-auth-title">Sign in to the ERP</h1>
<p class="erp-auth-lead">Use your KUHU staff account.</p>
<form method="post" action="/login" class="erp-form">${csrf(ctx)}<input type="hidden" name="next" value="${next}">
  ${field({ label: "Work email", name: "email", type: "email", required: true, autocomplete: "username", value: ctx.query.get("email") ?? "" })}
  ${field({ label: "Password", name: "password", type: "password", required: true, autocomplete: "current-password" })}
  <button class="btn primary wide" type="submit">Sign in</button>
</form>
<p class="erp-auth-alt"><a href="${siteUrl("/forgot")}">Forgotten your password?</a></p>
${config.devTools ? html`<div class="erp-dev-note"><strong>Development</strong> · admin@kuhu.local / <code>kuhu-admin-2026</code><br>editor@, community@, moderator@, support@, partner@, accounts@, people@kuhu.local / <code>kuhu-member-2026</code></div>` : ""}`));
  });

  r.post("/login", (ctx) => {
    const email = ctx.str("email", 200).toLowerCase();
    const next = safeNext(ctx.str("next", 500), "/admin");
    if (!hit(`erp-login:${ctx.ip}`, 20, 15 * 60_000).ok || !hit(`erp-login:${email}`, 8, 15 * 60_000).ok) throw new HttpError(429, "Too many attempts. Please wait 15 minutes.");
    const user = findUserByEmail(email);
    const ok = verifyPassword(ctx.str("password", 300), user?.password_hash ?? DUMMY);
    const fail = (msg: string) => { ctx.setFlash(msg, "error"); ctx.redirect(`/login?email=${encodeURIComponent(email)}&next=${encodeURIComponent(next)}`); };
    if (!user || !ok || user.status !== "active") return fail("Those details don't match an active staff account.");
    if (!staffAccess(user.id).roles.length) {
      audit(user.id, "erp.login_refused", { type: "user", id: user.id }, { ip: ctx.ip, meta: { reason: "not staff" } });
      return fail("This sign-in is for KUHU staff. Members can enter KUHU from the website.");
    }
    startSession(ctx, user.id, false);
    audit(user.id, "erp.login", { type: "user", id: user.id }, { ip: ctx.ip });
    if (user.mfa_enabled_at) return ctx.redirect(`/mfa?next=${encodeURIComponent(next)}`);
    if (staffMfaRequired()) return ctx.redirect("/security?setup=1");
    ctx.redirect(next);
  });

  r.post("/logout", (ctx) => {
    if (ctx.session) revokeSession(ctx.session.id);
    ctx.clearCookie(ctx.cookieName("kuhu_sid"));
    ctx.setFlash("You've signed out of the ERP.", "info");
    ctx.redirect("/login");
  });

  r.get("/forgot", (ctx) => ctx.redirect(siteUrl("/forgot")));

  r.get("/mfa", requireUser, (ctx) => {
    if (!ctx.user!.mfaEnabled) return ctx.redirect("/security");
    ctx.html(erpAuthPage(ctx, "Two-step verification", html`
<h1 class="erp-auth-title">Two-step verification</h1>
<p class="erp-auth-lead">Enter the 6-digit code from your authenticator app.</p>
<form method="post" action="/mfa" class="erp-form">${csrf(ctx)}<input type="hidden" name="next" value="${safeNext(ctx.query.get("next"), "/admin")}">
  ${field({ label: "Verification code", name: "code", required: true, autocomplete: "one-time-code", maxlength: 6, pattern: "\\d{6}" })}
  <button class="btn primary wide" type="submit">Verify</button>
</form>
<form method="post" action="/logout" class="erp-auth-alt">${csrf(ctx)}<button class="link-button" type="submit">Use a different account</button></form>`));
  });

  r.post("/mfa", requireUser, (ctx) => {
    if (!hit(`erp-mfa:${ctx.user!.id}`, 6, 5 * 60_000).ok) throw new HttpError(429, "Too many codes tried. Please wait five minutes.");
    const u = getUser(ctx.user!.id)!;
    if (!u.mfa_secret || !verifyTotp(u.mfa_secret, ctx.str("code", 10), clock.ms())) {
      ctx.setFlash("That code didn't match. Codes refresh every 30 seconds.", "error");
      return ctx.redirect(`/mfa?next=${encodeURIComponent(safeNext(ctx.str("next"), "/admin"))}`);
    }
    markSessionMfa(ctx.session!.id);
    audit(u.id, "erp.mfa_verified", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.redirect(safeNext(ctx.str("next"), "/admin"));
  });

  // ---- sign-in & security (reachable before MFA enrolment so staff can enrol) ----
  r.get("/security", requireUser, (ctx) => {
    if (!ctx.user!.isStaff) throw new HttpError(403, "This area is for KUHU staff.");
    const u = getUser(ctx.user!.id)!;
    const pending = !u.mfa_enabled_at && u.mfa_secret;
    const otpauth = pending ? `otpauth://totp/KUHU%20ERP:${encodeURIComponent(u.email)}?secret=${u.mfa_secret}&issuer=KUHU` : "";
    const required = staffMfaRequired();
    const sessions = listSessions(u.id);
    ctx.html(erpPage(ctx, { title: "Sign-in & security", active: "" }, html`
<div class="page-head"><div><h1>Sign-in & security</h1><p>${u.email}</p></div></div>
${required && !u.mfa_enabled_at ? html`<div class="erp-alert erp-alert-info">Two-step verification is required for staff. Set it up to continue into the ERP.</div>` : ""}
<div class="split">
  <section class="panel" id="mfa"><div class="panel-head"><h2>Two-step verification</h2>${u.mfa_enabled_at ? statusPill("active", "On") : statusPill("draft", "Off")}</div>
    ${u.mfa_enabled_at ? html`<p>Enabled ${fmtDate(u.mfa_enabled_at)}. You'll be asked for a code each time you sign in.</p>`
      : pending ? html`<p>Add this key to Google Authenticator, Microsoft Authenticator, 1Password or Authy, then enter the 6-digit code.</p>
        <p class="setup-key"><code data-copy title="Click to copy">${u.mfa_secret}</code></p><p class="hint"><a href="${otpauth}">Open in authenticator app</a></p>
        <form method="post" action="/security/mfa/enable" class="erp-form">${csrf(ctx)}${field({ label: "Code from your app", name: "code", required: true, autocomplete: "one-time-code", maxlength: 6 })}<div class="form-actions"><button class="btn primary" type="submit">Turn on</button></div></form>`
      : html`<p>Protect the ERP with a code from an authenticator app.</p><form method="post" action="/security/mfa/setup">${csrf(ctx)}<button class="btn primary" type="submit">Set up two-step verification</button></form>`}
  </section>
  <form class="panel erp-form" method="post" action="/security/password">${csrf(ctx)}<div class="panel-head"><h2>Password</h2></div>
    ${field({ label: "Current password", name: "current", type: "password", required: true, autocomplete: "current-password" })}
    ${field({ label: "New password", name: "password", type: "password", required: true, autocomplete: "new-password", hint: "At least 10 characters. Other sessions will be signed out." })}
    <div class="form-actions"><button class="btn" type="submit">Change password</button></div></form>
</div>
<section class="panel"><div class="panel-head"><h2>Active sessions</h2></div>${table(["Device", "IP", "Started", "Last active"], sessions.map((s) => [s.user_agent ? s.user_agent.replace(/^Mozilla\/5\.0 \(([^)]+)\).*$/, "$1").slice(0, 70) : "Unknown", s.ip ?? "", fmtDate(s.created_at), s.id === ctx.session!.id ? statusPill("active", "this session") : relative(s.last_seen_at, clock.ms())]))}</section>`));
  });

  r.post("/security/mfa/setup", requireUser, (ctx) => {
    run("UPDATE users SET mfa_secret = ? WHERE id = ? AND mfa_enabled_at IS NULL", generateTotpSecret(), ctx.user!.id);
    ctx.redirect("/security#mfa");
  });

  r.post("/security/mfa/enable", requireUser, (ctx) => {
    const u = getUser(ctx.user!.id)!;
    if (!hit(`erp-mfa-setup:${u.id}`, 8, 10 * 60_000).ok) throw new HttpError(429, "Too many attempts.");
    if (!u.mfa_secret || !verifyTotp(u.mfa_secret, ctx.str("code", 10), clock.ms())) { ctx.setFlash("That code didn't match — check your device clock and try the newest code.", "error"); return ctx.redirect("/security#mfa"); }
    run("UPDATE users SET mfa_enabled_at = ? WHERE id = ?", clock.iso(), u.id);
    markSessionMfa(ctx.session!.id);
    audit(u.id, "auth.mfa_enabled", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.setFlash("Two-step verification is on.");
    ctx.redirect("/admin");
  });

  r.post("/security/password", requireUser, (ctx) => {
    if (!hit(`erp-pw:${ctx.user!.id}`, 5, 15 * 60_000).ok) throw new HttpError(429, "Too many attempts.");
    const u = getUser(ctx.user!.id)!;
    if (!verifyPassword(ctx.str("current", 300), u.password_hash)) { ctx.setFlash("Your current password didn't match.", "error"); return ctx.redirect("/security"); }
    const problem = passwordProblem(ctx.str("password", 300));
    if (problem) { ctx.setFlash(problem, "error"); return ctx.redirect("/security"); }
    setPassword(u.id, ctx.str("password", 300));
    revokeAllSessions(u.id, ctx.session!.id);
    audit(u.id, "auth.password_changed", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.setFlash("Password changed. Other sessions have been signed out.");
    ctx.redirect("/security");
  });
}
