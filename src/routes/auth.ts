import { config, erpUrl, runtime } from "../config.ts";
import { clock } from "../lib/clock.ts";
import { HttpError, safeNext, type Context, type Router } from "../lib/http.ts";
import { html } from "../lib/html.ts";
import { hit } from "../lib/ratelimit.ts";
import { hashPassword, passwordProblem, randomToken, verifyPassword, verifyTotp } from "../lib/security.ts";
import { audit } from "../domain/audit.ts";
import { sendEmail } from "../domain/notify.ts";
import { consumeToken, createSession, createUser, findUserByEmail, getUser, issueToken, markSessionMfa, recordConsent, revokeAllSessions, revokeSession, setPassword } from "../domain/users.ts";
import { run } from "../db/index.ts";
import { publicPage } from "../views/layout.ts";
import { checkbox, csrf, field, hero } from "../views/ui.ts";
import { requireUser } from "./guards.ts";

const DUMMY_HASH = hashPassword(randomToken(12));
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]{2,}$/;

export function startSession(ctx: Context, userId: string, mfaVerified: boolean) {
  const token = createSession(userId, { ip: ctx.ip, userAgent: String(ctx.req.headers["user-agent"] ?? ""), mfaVerified });
  ctx.setCookie(ctx.cookieName("kuhu_sid"), token, { maxAgeSec: config.sessionDays * 86_400 });
  ctx.setCookie(ctx.cookieName("kuhu_csrf"), randomToken(24), { maxAgeSec: 60 * 60 * 24 * 30 }); // rotate CSRF token on privilege change
}

export function sendVerification(userId: string, email: string, next = "/home") {
  const token = issueToken(userId, "verify_email", 48 * 3_600_000);
  sendEmail(email, "Confirm your email for KUHU", `Welcome to KUHU.\n\nPlease confirm your email address to continue:\n${runtime.baseUrl}/verify-email/${token}?next=${encodeURIComponent(next)}\n\nThis link expires in 48 hours.`, "verify_email");
}

function authShell(ctx: Context, title: string, eyebrow: string, lead: string, form: unknown, aside?: unknown) {
  return publicPage(ctx, { title, page: "enter", noindex: true }, html`${hero(eyebrow, title, lead)}
<section class="section container"><div class="split auth-split">${form}${aside ?? ""}</div></section>`);
}

export function registerAuth(r: Router) {
  r.get("/enter", (ctx) => {
    if (ctx.user) return ctx.redirect(safeNext(ctx.query.get("next"), "/home"));
    const next = safeNext(ctx.query.get("next"), "");
    ctx.html(authShell(ctx, "Enter KUHU", "My KUHU", "Welcome back. Your circles, rooms and reservations are waiting.", html`
<form class="form-shell" method="post" action="/enter">${csrf(ctx)}<input type="hidden" name="next" value="${next}">
  <div class="form-grid">
    ${field({ label: "Email", name: "email", type: "email", required: true, autocomplete: "email", full: true, value: ctx.query.get("email") ?? "" })}
    ${field({ label: "Password", name: "password", type: "password", required: true, autocomplete: "current-password", full: true })}
  </div>
  <div class="form-actions"><a href="/forgot" class="text-link">Forgotten your password?</a><button class="btn primary" type="submit">Enter KUHU</button></div>
</form>`, html`<div class="panel"><h2>New to KUHU?</h2><p>Membership opens the rooms, circles, salons and experiences for your tier.</p><div class="card-actions"><a class="btn" href="/membership">Explore Membership</a><a class="btn ghost" href="/join${next ? `?next=${encodeURIComponent(next)}` : ""}">Create an account</a></div>
${config.devTools ? html`<div class="notice dev-note"><strong>Development accounts</strong> (password <code>kuhu-member-2026</code>): circle@, plus@, prive@, signature@, guest@kuhu.local. Staff sign in to the separate <a href="${erpUrl("/login")}">KUHU ERP</a>.</div>` : ""}</div>`));
  });

  r.post("/enter", (ctx) => {
    const email = ctx.str("email", 200).toLowerCase();
    const next = ctx.str("next", 500);
    if (!hit(`login:${ctx.ip}`, 20, 15 * 60_000).ok || !hit(`login:${email}`, 8, 15 * 60_000).ok) throw new HttpError(429, "Too many attempts. Please wait 15 minutes, or reset your password.");
    const user = findUserByEmail(email);
    const ok = verifyPassword(ctx.str("password", 300), user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok || user.status === "erased") {
      ctx.setFlash("That email and password don't match our records.", "error");
      return ctx.redirect(`/enter?email=${encodeURIComponent(email)}${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    }
    if (user.status === "suspended") {
      ctx.setFlash("This account is suspended. Please contact KUHU care if you believe this is a mistake.", "error");
      return ctx.redirect("/contact");
    }
    startSession(ctx, user.id, false);
    audit(user.id, "auth.login", { type: "user", id: user.id }, { ip: ctx.ip });
    if (user.mfa_enabled_at) return ctx.redirect(`/mfa?next=${encodeURIComponent(safeNext(next))}`);
    ctx.redirect(safeNext(next, "/home"));
  });

  r.get("/join", (ctx) => {
    if (ctx.user) return ctx.redirect(safeNext(ctx.query.get("next")));
    const next = safeNext(ctx.query.get("next"), "/membership");
    ctx.html(authShell(ctx, "Create your account", "Join KUHU", "An account is the first step. Your membership activates after a secure checkout.", html`
<form class="form-shell" method="post" action="/join">${csrf(ctx)}<input type="hidden" name="next" value="${next}">
  <div class="form-grid">
    ${field({ label: "Your name", name: "name", required: true, autocomplete: "name", maxlength: 60, hint: "How you'd like to appear in KUHU. You can change this later." })}
    ${field({ label: "Email", name: "email", type: "email", required: true, autocomplete: "email" })}
    ${field({ label: "Password", name: "password", type: "password", required: true, autocomplete: "new-password", full: true, hint: "At least 10 characters." })}
  </div>
  <div class="checks">
    ${checkbox("terms", html`I agree to the <a href="/terms" target="_blank">Terms</a>, <a href="/privacy" target="_blank">Privacy Policy</a> and <a href="/community-guidelines" target="_blank">Community Guidelines</a>.`, false, { required: true })}
    ${checkbox("newsletter", "Send me occasional letters from the KUHU journal.", false)}
  </div>
  <div class="form-actions"><a class="text-link" href="/enter">I already have an account</a><button class="btn primary" type="submit">Create account</button></div>
</form>`, html`<div class="panel"><h2>What happens next</h2><ul class="feature-list"><li>Confirm your email address.</li><li>Choose your membership and pay securely.</li><li>Complete a short welcome — name, interests, privacy choices.</li><li>Step inside.</li></ul></div>`));
  });

  r.post("/join", (ctx) => {
    if (!hit(`join:${ctx.ip}`, 10, 3_600_000).ok) throw new HttpError(429, "Too many sign-ups from this connection. Please try later.");
    const name = ctx.str("name", 60), email = ctx.str("email", 200).toLowerCase(), password = ctx.str("password", 300);
    const next = safeNext(ctx.str("next", 500), "/membership");
    const fail = (m: string) => { ctx.setFlash(m, "error"); ctx.redirect(`/join?next=${encodeURIComponent(next)}`); };
    if (!name) return fail("Please tell us your name.");
    if (!EMAIL_RE.test(email)) return fail("Please enter a valid email address.");
    if (!ctx.bool("terms")) return fail("Please accept the terms to continue.");
    const problem = passwordProblem(password);
    if (problem) return fail(problem);
    if (findUserByEmail(email)) return fail("An account with this email already exists. Try entering KUHU instead.");
    const user = createUser({ email, password, displayName: name, verified: config.demoMode });
    if (ctx.bool("newsletter")) {
      run("INSERT OR IGNORE INTO newsletter_subscribers (id, email, user_id, source, token, consent_at, created_at) VALUES (?, ?, ?, 'signup', ?, ?, ?)", `nsl_${randomToken(8)}`, email, user.id, randomToken(16), clock.iso(), clock.iso());
      recordConsent(user.id, email, "newsletter", true, "signup");
    }
    startSession(ctx, user.id, false);
    if (config.demoMode) return ctx.redirect(next);
    sendVerification(user.id, email, next);
    ctx.redirect(`/verify-email?next=${encodeURIComponent(next)}`);
  });

  r.post("/logout", (ctx) => {
    if (ctx.session) revokeSession(ctx.session.id);
    ctx.clearCookie("kuhu_sid");
    ctx.clearCookie("kuhu_preview_plan");
    ctx.clearCookie("kuhu_site_preview");
    ctx.setFlash("You've left KUHU. See you soon.", "info");
    ctx.redirect("/");
  });

  r.get("/verify-email", requireUser, (ctx) => {
    const next = safeNext(ctx.query.get("next"), "/membership");
    if (ctx.user!.emailVerified) return ctx.redirect(next);
    ctx.html(publicPage(ctx, { title: "Confirm your email", noindex: true }, html`${hero("One more step", "Please confirm your email.", `We've sent a link to ${ctx.user!.email}. It expires in 48 hours.`)}
<section class="section-tight container"><form class="form-shell narrow" method="post" action="/verify-email/resend">${csrf(ctx)}<input type="hidden" name="next" value="${next}">
<p>Didn't receive it? Check your spam folder, or send it again.</p>${config.devTools ? html`<p class="hint">Development: open the <a href="/dev/mailbox">dev mailbox</a> to read the email.</p>` : ""}
<div class="form-actions"><button class="btn" type="submit">Send the link again</button></div></form></section>`));
  });

  r.post("/verify-email/resend", requireUser, (ctx) => {
    if (!hit(`verify:${ctx.user!.id}`, 3, 3_600_000).ok) throw new HttpError(429, "Please wait a little before requesting another link.");
    sendVerification(ctx.user!.id, ctx.user!.email, safeNext(ctx.str("next"), "/membership"));
    ctx.setFlash("A new link is on its way.");
    ctx.redirect(`/verify-email?next=${encodeURIComponent(safeNext(ctx.str("next"), "/membership"))}`);
  });

  r.get("/verify-email/:token", (ctx) => {
    const userId = consumeToken(ctx.params.token, "verify_email");
    if (!userId) throw new HttpError(400, "This confirmation link is invalid or has expired. Enter KUHU to request a new one.");
    run("UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?", clock.iso(), clock.iso(), userId);
    audit(userId, "auth.email_verified", { type: "user", id: userId });
    ctx.setFlash("Thank you — your email is confirmed.");
    ctx.redirect(ctx.user?.id === userId ? safeNext(ctx.query.get("next"), "/membership") : `/enter?next=${encodeURIComponent(safeNext(ctx.query.get("next"), "/membership"))}`);
  });

  r.get("/forgot", (ctx) => ctx.html(authShell(ctx, "Reset your password", "My KUHU", "We'll email you a link to choose a new password.", html`
<form class="form-shell" method="post" action="/forgot">${csrf(ctx)}<div class="form-grid">${field({ label: "Email", name: "email", type: "email", required: true, autocomplete: "email", full: true })}</div>
<div class="form-actions"><button class="btn primary" type="submit">Send reset link</button></div></form>`)));

  r.post("/forgot", (ctx) => {
    const email = ctx.str("email", 200).toLowerCase();
    if (!hit(`forgot:${ctx.ip}`, 5, 3_600_000).ok) throw new HttpError(429, "Please try again later.");
    const user = findUserByEmail(email);
    if (user && user.status === "active") {
      const token = issueToken(user.id, "reset_password", 60 * 60_000);
      sendEmail(user.email, "Reset your KUHU password", `Choose a new password here (valid for one hour):\n${runtime.baseUrl}/reset/${token}\n\nIf you didn't ask for this, you can ignore this email.`, "reset_password");
    }
    ctx.setFlash("If that email belongs to a KUHU account, a reset link is on its way.", "info");
    ctx.redirect("/enter");
  });

  r.get("/reset/:token", (ctx) => ctx.html(authShell(ctx, "Choose a new password", "My KUHU", "Choose something memorable and unique to KUHU.", html`
<form class="form-shell" method="post" action="/reset/${ctx.params.token}">${csrf(ctx)}<div class="form-grid">${field({ label: "New password", name: "password", type: "password", required: true, autocomplete: "new-password", full: true, hint: "At least 10 characters." })}</div>
<div class="form-actions"><button class="btn primary" type="submit">Save password</button></div></form>`)));

  r.post("/reset/:token", (ctx) => {
    const pw = ctx.str("password", 300);
    const problem = passwordProblem(pw);
    if (problem) { ctx.setFlash(problem, "error"); return ctx.redirect(`/reset/${ctx.params.token}`); }
    const userId = consumeToken(ctx.params.token, "reset_password");
    if (!userId) throw new HttpError(400, "This reset link is invalid or has expired.");
    setPassword(userId, pw);
    revokeAllSessions(userId);
    audit(userId, "auth.password_reset", { type: "user", id: userId }, { ip: ctx.ip });
    ctx.clearCookie("kuhu_sid");
    ctx.setFlash("Password updated. Please enter KUHU with your new password.");
    ctx.redirect("/enter");
  });

  r.get("/mfa", requireUser, (ctx) => {
    if (!ctx.user!.mfaEnabled) return ctx.redirect("/account/security");
    ctx.html(authShell(ctx, "Two-step verification", "Security", "Enter the 6-digit code from your authenticator app.", html`
<form class="form-shell" method="post" action="/mfa">${csrf(ctx)}<input type="hidden" name="next" value="${safeNext(ctx.query.get("next"))}">
<div class="form-grid">${field({ label: "Code", name: "code", required: true, autocomplete: "one-time-code", full: true, pattern: "\\d{6}", maxlength: 6 })}</div>
<div class="form-actions"><button class="btn primary" type="submit">Verify</button></div></form>`));
  });

  r.post("/mfa", requireUser, (ctx) => {
    if (!hit(`mfa:${ctx.user!.id}`, 6, 5 * 60_000).ok) throw new HttpError(429, "Too many codes tried. Please wait five minutes.");
    const u = getUser(ctx.user!.id)!;
    if (!u.mfa_secret || !verifyTotp(u.mfa_secret, ctx.str("code", 10), clock.ms())) {
      ctx.setFlash("That code didn't match. Codes refresh every 30 seconds.", "error");
      return ctx.redirect(`/mfa?next=${encodeURIComponent(safeNext(ctx.str("next")))}`);
    }
    markSessionMfa(ctx.session!.id);
    audit(u.id, "auth.mfa_verified", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.redirect(safeNext(ctx.str("next"), "/home"));
  });
}
