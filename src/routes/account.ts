import { all, insert, one, parseJson, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { fmtDate, fmtDateTime, money, relative } from "../lib/format.ts";
import { HttpError, type Router } from "../lib/http.ts";
import { html, raw } from "../lib/html.ts";
import { hit } from "../lib/ratelimit.ts";
import { generateTotpSecret, newId, passwordProblem, randomToken, verifyPassword, verifyTotp } from "../lib/security.ts";
import { audit } from "../domain/audit.ts";
import { getPlan } from "../domain/plans.ts";
import { getSetting, staffMfaRequired } from "../domain/settings.ts";
import { invoicesFor } from "../domain/payments.ts";
import { cancelAtPeriodEnd, cancelScheduledChange, currentSubscription, membershipTimeline, resumeSubscription, STATUS_LABEL } from "../domain/subscriptions.ts";
import { AVATARS, exportUserData, getProfile, getUser, INTERESTS, listSessions, recordConsent, revokeAllSessions, revokeSession, setPassword } from "../domain/users.ts";
import { bareDocument, memberPage } from "../views/layout.ts";
import { getInvoice, invoiceDocument } from "../views/documents.ts";
import { deleteMedia, mediaUrlById, saveUpload } from "../domain/media.ts";
import { checkbox, csrf, emptyState, field, pageHead, postButton, statusPill, table, tabs } from "../views/ui.ts";
import { ent, requireUser } from "./guards.ts";

const accountTabs = (active: string) => tabs([
  { href: "/account", label: "Profile", active: active === "profile" },
  { href: "/account/membership", label: "Membership & billing", active: active === "membership" },
  { href: "/account/security", label: "Security", active: active === "security" },
  { href: "/account/privacy", label: "Privacy & data", active: active === "privacy" },
]);

const EVENT_LABEL: Record<string, string> = {
  activated: "Membership started", renewed: "Renewed", cancel_scheduled: "Set to end at period close", resumed: "Auto-renew resumed", expired: "Ended",
  replaced: "Replaced by a new plan", renewal_due: "Renewal due", renewal_failed: "Renewal payment failed", refunded: "Refunded", disputed: "Payment disputed",
  dispute_resolved: "Dispute resolved", downgrade_scheduled: "Plan change scheduled", plan_changed: "Plan changed", terminated: "Ended by KUHU",
  activated_without_payment: "Activated (no payment due)", scheduled_change_removed: "Scheduled change removed",
};

export function registerAccount(r: Router) {
  // ------------------------------------------------------------ profile
  r.get("/account", requireUser, (ctx) => {
    const p = getProfile(ctx.user!.id)!;
    const interests = parseJson<string[]>(p.interests, []);
    const blocked = all<{ blocked_id: string; display_name: string }>("SELECT b.blocked_id, p.display_name FROM user_blocks b JOIN user_profiles p ON p.user_id = b.blocked_id WHERE b.blocker_id = ?", ctx.user!.id);
    ctx.html(memberPage(ctx, ent(ctx), { title: "Account", active: "account" }, html`
${pageHead("Account", ctx.user!.email)}${accountTabs("profile")}
<form class="panel photo-field" method="post" action="/account/photo" enctype="multipart/form-data">${csrf(ctx)}
  <img class="photo-preview" id="photo-preview" src="${mediaUrlById(p.photo_media_id) ?? ""}" alt="" ${p.photo_media_id ? "" : raw("hidden")}>
  <div><h2>Profile photo</h2><p class="hint">Optional. Shown to members beside your name. JPEG, PNG or WebP up to 5 MB.</p>
  <div class="media-field-actions"><label class="btn small upload-btn">Choose photo<input type="file" name="photo" accept="image/png,image/jpeg,image/webp" data-photo-input="#photo-preview" required></label><button class="btn small primary" type="submit">Upload</button>
  ${p.photo_media_id ? html`<button class="btn small ghost" type="submit" formaction="/account/photo/remove" formnovalidate>Remove photo</button>` : ""}</div></div>
</form>
<form class="form-shell wide" method="post" action="/account/profile">${csrf(ctx)}
  <div class="form-grid">
    ${field({ label: "Display name", name: "display_name", value: p.display_name, required: true, maxlength: 60 })}
    ${field({ label: "City", name: "city", value: p.city, maxlength: 60 })}
    <div class="field full"><span class="label">Avatar</span><div class="avatar-picker">${Object.entries(AVATARS).map(([k, g]) => html`<label><input type="radio" name="avatar" value="${k}" ${p.avatar === k ? raw("checked") : ""}><span class="avatar avatar-lg">${g}</span></label>`)}</div></div>
    ${field({ label: "About you", name: "bio", type: "textarea", rows: 3, value: p.bio, full: true, maxlength: 400 })}
  </div>
  <fieldset><legend>Interests</legend><div class="chip-checks">${INTERESTS.map((i) => html`<label class="chip-check"><input type="checkbox" name="interests" value="${i}" ${interests.includes(i) ? raw("checked") : ""}><span>${i}</span></label>`)}</div></fieldset>
  <fieldset><legend>Visibility</legend><div class="checks">
    ${checkbox("directory_opt_in", "List me in the member directory", Boolean(p.directory_opt_in))}
    ${checkbox("show_city", "Show my city on my profile", Boolean(p.show_city))}
    ${checkbox("typing_indicators", "Show when I'm typing in rooms", Boolean(p.typing_indicators))}
    ${field({ label: "Private messages", name: "dm_preference", type: "select", value: p.dm_preference, options: [["nobody", "Nobody"], ["members", "Fellow members"]] })}
  </div></fieldset>
  <div class="form-actions"><button class="btn primary" type="submit">Save profile</button></div>
</form>
<section class="panel"><h2>Blocked members</h2>${blocked.length ? html`<div class="list">${blocked.map((b) => html`<div class="list-item"><span>${b.display_name}</span>${postButton(ctx, `/account/unblock/${b.blocked_id}`, "Unblock", { className: "btn small ghost" })}</div>`)}</div>` : html`<p>You haven't blocked anyone. You can block a member from their messages.</p>`}</section>`));
  });

  r.post("/account/profile", requireUser, (ctx) => {
    const prev = getProfile(ctx.user!.id)!;
    run(`UPDATE user_profiles SET display_name = ?, city = ?, avatar = ?, bio = ?, interests = ?, directory_opt_in = ?, show_city = ?, typing_indicators = ?, dm_preference = ?, updated_at = ? WHERE user_id = ?`,
      ctx.str("display_name", 60) || prev.display_name, ctx.str("city", 60), ctx.str("avatar") in AVATARS ? ctx.str("avatar") : prev.avatar, ctx.str("bio", 400),
      JSON.stringify(ctx.arr("interests").filter((i) => INTERESTS.includes(i))), ctx.bool("directory_opt_in"), ctx.bool("show_city"), ctx.bool("typing_indicators"),
      ctx.str("dm_preference") === "members" ? "members" : "nobody", clock.iso(), ctx.user!.id);
    if (Boolean(prev.directory_opt_in) !== ctx.bool("directory_opt_in")) recordConsent(ctx.user!.id, ctx.user!.email, "directory", ctx.bool("directory_opt_in"), "account");
    ctx.setFlash("Profile saved.");
    ctx.redirect("/account");
  });

  r.post("/account/photo", requireUser, (ctx) => {
    if (!hit(`photo:${ctx.user!.id}`, 10, 3_600_000).ok) throw new HttpError(429, "Please try again later.");
    try {
      const prev = getProfile(ctx.user!.id)?.photo_media_id;
      const m = saveUpload(ctx.files.find((f) => f.field === "photo"), { alt: `${ctx.user!.displayName}'s profile photo`, folder: "Members", actorId: ctx.user!.id });
      run("UPDATE user_profiles SET photo_media_id = ?, updated_at = ? WHERE user_id = ?", m.id, clock.iso(), ctx.user!.id);
      if (prev) deleteMedia(prev, ctx.user!.id);
      ctx.setFlash("Photo updated.");
    } catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect("/account");
  });

  r.post("/account/photo/remove", requireUser, (ctx) => {
    const prev = getProfile(ctx.user!.id)?.photo_media_id;
    run("UPDATE user_profiles SET photo_media_id = NULL WHERE user_id = ?", ctx.user!.id);
    if (prev) deleteMedia(prev, ctx.user!.id);
    ctx.setFlash("Photo removed.");
    ctx.redirect("/account");
  });

  r.post("/account/unblock/:id", requireUser, (ctx) => {
    run("DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?", ctx.user!.id, ctx.params.id);
    ctx.redirect("/account");
  });

  // ------------------------------------------------------------ membership & billing
  r.get("/account/membership", requireUser, (ctx) => {
    const u = ctx.user!;
    const sub = currentSubscription(u.id);
    const plan = sub ? getPlan(sub.plan_id) : undefined;
    const next = sub?.scheduled_plan_id ? getPlan(sub.scheduled_plan_id) : undefined;
    const active = sub && ["active", "trialing", "past_due"].includes(sub.status);
    const invoices = invoicesFor(u.id);
    const timeline = membershipTimeline(u.id);
    const gifts = all<{ code: string; email: string; redeemed_at: string | null; plan_id: string; created_at: string }>("SELECT code, email, redeemed_at, plan_id, created_at FROM invitations WHERE kind = 'gift' AND purchaser_id = ? ORDER BY created_at DESC", u.id);
    const grace = getSetting("past_due_grace_days");
    ctx.html(memberPage(ctx, ent(ctx), { title: "Membership", active: "membership" }, html`
${pageHead("Membership & billing")}${accountTabs("membership")}
<div class="split">
  <section class="panel highlight membership-card" data-reveal>
    ${sub && plan ? html`<span class="eyebrow">${STATUS_LABEL[sub.status]}</span><h2 class="plan-name">${plan.label}</h2>
      <ul class="detail-list">
        <li><span>Status</span>${statusPill(sub.status, STATUS_LABEL[sub.status])}${sub.source !== "purchase" ? html` <span class="hint inline">(${sub.source === "grant" ? "complimentary" : sub.source})</span>` : ""}</li>
        <li><span>${active ? (sub.cancel_at_period_end || sub.source !== "purchase" ? "Access through" : "Renews on") : "Ended"}</span><strong>${fmtDate(sub.current_period_end)}</strong></li>
        ${active && sub.source === "purchase" ? html`<li><span>Auto-renew</span>${sub.cancel_at_period_end ? "Off — you won't be charged again" : `On · ${money(sub.interval === "year" ? plan.annual_price : plan.monthly_price)} per ${sub.interval}`}</li>` : ""}
        ${sub.status === "past_due" ? html`<li><span>Grace period</span>Access continues for ${grace} days after the renewal date while we retry payment.</li>` : ""}
        ${next ? html`<li><span>Scheduled change</span>Moves to ${next.label} on ${fmtDate(sub.current_period_end)}</li>` : ""}
      </ul>
      <div class="card-actions">
        ${sub.status === "past_due" ? html`<a class="btn primary" href="/checkout/${plan.slug}?interval=${sub.interval}">Renew now</a>` : ""}
        ${active ? html`<a class="btn" href="/membership">Change plan</a>` : html`<a class="btn primary" href="/membership">Rejoin KUHU</a>`}
        ${next ? postButton(ctx, "/account/membership/cancel-change", "Keep current plan", { className: "btn ghost" }) : ""}
        ${active && sub.source === "purchase" && !sub.cancel_at_period_end ? postButton(ctx, "/account/membership/cancel", "Cancel membership", { className: "btn ghost", confirm: `Your membership will end on ${fmtDate(sub.current_period_end)} and you won't be charged again. Continue?` }) : ""}
        ${active && sub.cancel_at_period_end && sub.source === "purchase" ? postButton(ctx, "/account/membership/resume", "Resume auto-renew", { className: "btn primary" }) : ""}
      </div>`
      : html`<h2>No membership yet</h2><p>Choose a tier to open KUHU's rooms, circles and experiences.</p><div class="card-actions"><a class="btn primary" href="/membership">Explore Membership</a></div>`}
  </section>
  <section class="panel" data-reveal><h2>Payment method</h2><p>Your card, UPI mandate or bank details are held securely by our payment partner — KUHU never sees or stores them. To change them, start a renewal or contact care and we'll send a secure link.</p>
    <h3 class="section-sub">Gift memberships you've sent</h3>${gifts.length ? html`<div class="list">${gifts.map((g) => html`<div class="list-item"><div><h4>${getPlan(g.plan_id)?.label} → ${g.email}</h4><p>Code ${g.code} · ${fmtDate(g.created_at)}</p></div>${g.redeemed_at ? statusPill("completed", "redeemed") : statusPill("pending", "not yet redeemed")}</div>`)}</div>` : html`<p class="hint">None yet. <a href="/membership/gift">Gift a membership</a></p>`}</section>
</div>
<section class="panel"><h2>Receipts</h2>${table(["Invoice", "Date", "For", "Amount", "", ""], invoices.map((i) => [i.number, fmtDate(i.issued_at), i.kind, money(i.total, i.currency), statusPill(i.payment_status), html`<a href="/account/invoices/${i.id}" target="_blank">View / print</a>`]), { empty: "No receipts yet." })}</section>
<section class="panel"><h2>History</h2>${timeline.length ? html`<ol class="timeline">${timeline.map((t) => html`<li><span class="timeline-symbol">✧</span><div><h4>${EVENT_LABEL[t.type] ?? t.type} · ${t.plan_label}</h4><p>${fmtDateTime(t.created_at)}${t.actor_id && t.actor_id !== u.id ? " · by KUHU" : ""}</p></div></li>`)}</ol>` : emptyState("No history yet.")}</section>`));
  });

  r.post("/account/membership/cancel", requireUser, (ctx) => {
    const sub = currentSubscription(ctx.user!.id);
    if (!sub) throw new HttpError(404, "No membership found.");
    try { const s = cancelAtPeriodEnd(sub.id, ctx.user!.id, ctx.str("reason", 300)); ctx.setFlash(`Done. You keep full access through ${fmtDate(s.current_period_end)}.`); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect("/account/membership");
  });

  r.post("/account/membership/resume", requireUser, (ctx) => {
    const sub = currentSubscription(ctx.user!.id);
    try { if (!sub) throw new Error("No membership found."); resumeSubscription(sub.id, ctx.user!.id); ctx.setFlash("Auto-renew is back on. Thank you for staying."); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect("/account/membership");
  });

  r.post("/account/membership/cancel-change", requireUser, (ctx) => {
    const sub = currentSubscription(ctx.user!.id);
    if (sub?.scheduled_plan_id) cancelScheduledChange(sub.id, ctx.user!.id);
    ctx.setFlash("You'll stay on your current plan.");
    ctx.redirect("/account/membership");
  });

  r.get("/account/invoices/:id", requireUser, (ctx) => {
    const inv = getInvoice(ctx.params.id);
    if (!inv || inv.user_id !== ctx.user!.id) throw new HttpError(404, "Invoice not found.");
    ctx.html(bareDocument(ctx, `Invoice ${inv.number}`, invoiceDocument(inv), "invoice-page"));
  });

  // ------------------------------------------------------------ security
  r.get("/account/security", requireUser, (ctx) => {
    const u = getUser(ctx.user!.id)!;
    const sessions = listSessions(u.id);
    const pendingSecret = !u.mfa_enabled_at && u.mfa_secret;
    const otpauth = pendingSecret ? `otpauth://totp/KUHU:${encodeURIComponent(u.email)}?secret=${u.mfa_secret}&issuer=KUHU` : "";
    ctx.html(memberPage(ctx, ent(ctx), { title: "Security", active: "account" }, html`
${pageHead("Security")}${accountTabs("security")}
<div class="split">
  <form class="panel" method="post" action="/account/password">${csrf(ctx)}<h2>Password</h2><div class="form-grid">
    ${field({ label: "Current password", name: "current", type: "password", required: true, autocomplete: "current-password", full: true })}
    ${field({ label: "New password", name: "password", type: "password", required: true, autocomplete: "new-password", full: true, hint: "At least 10 characters. Other devices will be signed out." })}
  </div><div class="form-actions"><button class="btn" type="submit">Change password</button></div></form>
  <section class="panel" id="mfa"><h2>Two-step verification</h2>
    ${u.mfa_enabled_at ? html`<p>${statusPill("active", "On")} since ${fmtDate(u.mfa_enabled_at)}. You'll enter a code from your authenticator app when you sign in.</p>
      <form method="post" action="/account/mfa/disable" class="form-grid">${csrf(ctx)}${field({ label: "Current code to turn off", name: "code", required: true, autocomplete: "one-time-code", maxlength: 6, full: true })}<div class="form-actions full"><button class="btn ghost small" type="submit">Turn off</button></div></form>`
      : pendingSecret ? html`<p>Add KUHU to your authenticator app (Google Authenticator, 1Password, Authy…) using this setup key, then enter the 6-digit code.</p>
      <p class="setup-key"><code data-copy>${u.mfa_secret}</code></p><p class="hint">Or open: <a href="${otpauth}">${otpauth.slice(0, 48)}…</a></p>
      <form method="post" action="/account/mfa/enable" class="form-grid">${csrf(ctx)}${field({ label: "Code from your app", name: "code", required: true, autocomplete: "one-time-code", maxlength: 6, full: true })}<div class="form-actions full"><button class="btn primary small" type="submit">Turn on</button></div></form>`
      : html`<p>Protect your account with a code from an authenticator app. ${ctx.user!.isStaff ? html`<strong>Required for staff.</strong>` : ""}</p>${postButton(ctx, "/account/mfa/setup", "Set up two-step verification", { className: "btn primary small" })}`}
  </section>
</div>
<section class="panel"><div class="panel-head"><h2>Where you're signed in</h2>${sessions.length > 1 ? postButton(ctx, "/account/sessions/revoke-others", "Sign out other devices", { className: "btn small ghost" }) : ""}</div>
${table(["Device", "Location", "Started", "Last active", ""], sessions.map((s) => [
      s.user_agent ? s.user_agent.replace(/^Mozilla\/5\.0 \(([^)]+)\).*$/, "$1").slice(0, 70) : "Unknown device", s.ip ?? "", fmtDate(s.created_at), relative(s.last_seen_at, clock.ms()),
      s.id === ctx.session!.id ? statusPill("active", "this device") : postButton(ctx, `/account/sessions/${s.id}/revoke`, "Sign out", { className: "btn small ghost" }),
    ]))}</section>`));
  });

  r.post("/account/password", requireUser, (ctx) => {
    if (!hit(`pw:${ctx.user!.id}`, 5, 15 * 60_000).ok) throw new HttpError(429, "Too many attempts.");
    const u = getUser(ctx.user!.id)!;
    if (!verifyPassword(ctx.str("current", 300), u.password_hash)) { ctx.setFlash("Your current password didn't match.", "error"); return ctx.redirect("/account/security"); }
    const problem = passwordProblem(ctx.str("password", 300));
    if (problem) { ctx.setFlash(problem, "error"); return ctx.redirect("/account/security"); }
    setPassword(u.id, ctx.str("password", 300));
    revokeAllSessions(u.id, ctx.session!.id);
    audit(u.id, "auth.password_changed", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.setFlash("Password changed. Other devices have been signed out.");
    ctx.redirect("/account/security");
  });

  r.post("/account/sessions/:id/revoke", requireUser, (ctx) => {
    if (listSessions(ctx.user!.id).some((s) => s.id === ctx.params.id)) revokeSession(ctx.params.id);
    ctx.setFlash("That device has been signed out.");
    ctx.redirect("/account/security");
  });

  r.post("/account/sessions/revoke-others", requireUser, (ctx) => {
    revokeAllSessions(ctx.user!.id, ctx.session!.id);
    ctx.setFlash("All other devices have been signed out.");
    ctx.redirect("/account/security");
  });

  r.post("/account/mfa/setup", requireUser, (ctx) => {
    run("UPDATE users SET mfa_secret = ?, mfa_enabled_at = NULL WHERE id = ? AND mfa_enabled_at IS NULL", generateTotpSecret(), ctx.user!.id);
    ctx.redirect("/account/security#mfa");
  });

  r.post("/account/mfa/enable", requireUser, (ctx) => {
    const u = getUser(ctx.user!.id)!;
    if (!hit(`mfa-setup:${u.id}`, 8, 10 * 60_000).ok) throw new HttpError(429, "Too many attempts.");
    if (!u.mfa_secret || !verifyTotp(u.mfa_secret, ctx.str("code", 10), clock.ms())) { ctx.setFlash("That code didn't match — check your device's clock and try the newest code.", "error"); return ctx.redirect("/account/security#mfa"); }
    run("UPDATE users SET mfa_enabled_at = ? WHERE id = ?", clock.iso(), u.id);
    run("UPDATE auth_sessions SET mfa_verified_at = ? WHERE id = ?", clock.iso(), ctx.session!.id);
    audit(u.id, "auth.mfa_enabled", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.setFlash("Two-step verification is on.");
    ctx.redirect("/account/security");
  });

  r.post("/account/mfa/disable", requireUser, (ctx) => {
    const u = getUser(ctx.user!.id)!;
    if (ctx.user!.isStaff && staffMfaRequired()) throw new HttpError(403, "Two-step verification is required for staff accounts.");
    if (!u.mfa_secret || !verifyTotp(u.mfa_secret, ctx.str("code", 10), clock.ms())) { ctx.setFlash("That code didn't match.", "error"); return ctx.redirect("/account/security#mfa"); }
    run("UPDATE users SET mfa_enabled_at = NULL, mfa_secret = NULL WHERE id = ?", u.id);
    audit(u.id, "auth.mfa_disabled", { type: "user", id: u.id }, { ip: ctx.ip });
    ctx.setFlash("Two-step verification is off.", "info");
    ctx.redirect("/account/security");
  });

  // ------------------------------------------------------------ privacy & data
  r.get("/account/privacy", requireUser, (ctx) => {
    const u = ctx.user!;
    const subscribed = one<{ unsubscribed_at: string | null }>("SELECT unsubscribed_at FROM newsletter_subscribers WHERE email = ?", u.email);
    const consents = all<{ kind: string; granted: number; source: string; created_at: string }>("SELECT kind, granted, source, created_at FROM consent_records WHERE user_id = ? ORDER BY created_at DESC LIMIT 30", u.id);
    const requests = all<{ type: string; status: string; created_at: string; note: string }>("SELECT * FROM data_requests WHERE user_id = ? ORDER BY created_at DESC", u.id);
    const pendingErasure = requests.some((x) => x.type === "erasure" && x.status === "pending");
    ctx.html(memberPage(ctx, ent(ctx), { title: "Privacy", active: "account" }, html`
${pageHead("Privacy & data")}${accountTabs("privacy")}
<div class="split">
  <section class="panel"><h2>Communication</h2>
    <form method="post" action="/account/newsletter">${csrf(ctx)}${checkbox("newsletter", "Send me letters from the KUHU journal", Boolean(subscribed && !subscribed.unsubscribed_at))}<div class="form-actions"><button class="btn small" type="submit">Save</button></div></form>
    <p class="hint">Service emails (receipts, renewals, security) are always sent.</p></section>
  <section class="panel"><h2>Your data</h2><p>Download everything KUHU holds about you as a JSON file.</p>${postButton(ctx, "/account/export", "Download my data", { className: "btn small" })}
    <h3 class="section-sub">Delete my account</h3><p>We'll erase your profile, posts and messages and close your account. Invoices are kept, de-identified, as tax law requires. Cancel any membership first.</p>
    ${pendingErasure ? html`<p class="notice">Your deletion request is being processed.</p>` : html`<form method="post" action="/account/delete-request" data-confirm="Request permanent deletion of your KUHU account?">${csrf(ctx)}${field({ label: "Type DELETE to confirm", name: "confirm", required: true })}<button class="btn small ghost" type="submit">Request deletion</button></form>`}</section>
</div>
<section class="panel"><h2>Consent history</h2>${table(["What", "Choice", "Where", "When"], consents.map((c) => [c.kind.replace(/_/g, " "), c.granted ? "Granted" : "Withdrawn", c.source, fmtDateTime(c.created_at)]))}</section>
${requests.length ? html`<section class="panel"><h2>Requests</h2>${table(["Type", "Status", "Requested"], requests.map((x) => [x.type, statusPill(x.status), fmtDate(x.created_at)]))}</section>` : ""}`));
  });

  r.post("/account/newsletter", requireUser, (ctx) => {
    const u = ctx.user!;
    const on = ctx.bool("newsletter");
    run(`INSERT INTO newsletter_subscribers (id, email, user_id, source, token, consent_at, created_at, unsubscribed_at) VALUES (?, ?, ?, 'account', ?, ?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET unsubscribed_at = excluded.unsubscribed_at, user_id = excluded.user_id`, newId("nsl"), u.email, u.id, randomToken(16), clock.iso(), clock.iso(), on ? null : clock.iso());
    recordConsent(u.id, u.email, "newsletter", on, "account");
    ctx.setFlash("Preferences saved.");
    ctx.redirect("/account/privacy");
  });

  r.post("/account/export", requireUser, (ctx) => {
    if (!hit(`export:${ctx.user!.id}`, 5, 3_600_000).ok) throw new HttpError(429, "Please wait before exporting again.");
    insert("data_requests", { id: newId("dsr"), user_id: ctx.user!.id, type: "export", status: "completed", created_at: clock.iso(), completed_at: clock.iso() });
    audit(ctx.user!.id, "privacy.export", { type: "user", id: ctx.user!.id });
    ctx.send(200, JSON.stringify(exportUserData(ctx.user!.id), null, 2), "application/json; charset=utf-8", { "Content-Disposition": 'attachment; filename="kuhu-my-data.json"', "Cache-Control": "no-store" });
  });

  r.post("/account/delete-request", requireUser, (ctx) => {
    if (ctx.str("confirm") !== "DELETE") { ctx.setFlash("Please type DELETE to confirm.", "error"); return ctx.redirect("/account/privacy"); }
    if (!one("SELECT 1 FROM data_requests WHERE user_id = ? AND type = 'erasure' AND status = 'pending'", ctx.user!.id)) {
      insert("data_requests", { id: newId("dsr"), user_id: ctx.user!.id, type: "erasure", status: "pending", created_at: clock.iso() });
      audit(ctx.user!.id, "privacy.erasure_requested", { type: "user", id: ctx.user!.id });
    }
    ctx.setFlash("Your request has been received. We'll confirm by email once it's complete.", "info");
    ctx.redirect("/account/privacy");
  });
}
