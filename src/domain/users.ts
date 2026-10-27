import { config } from "../config.ts";
import { all, insert, one, run, tx, update } from "../db/index.ts";
import { bus } from "../lib/bus.ts";
import { addDays, addMs, clock } from "../lib/clock.ts";
import type { AuthUser, SessionInfo } from "../lib/http.ts";
import { hashPassword, newId, randomToken, sha256 } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { staffAccess } from "./permissions.ts";
import { mediaUrlById } from "./media.ts";

export interface UserRow {
  id: string; email: string; password_hash: string; email_verified_at: string | null; status: string;
  mfa_secret: string | null; mfa_enabled_at: string | null; last_login_at: string | null; created_at: string; updated_at: string;
}
export interface ProfileRow {
  user_id: string; display_name: string; avatar: string; bio: string; city: string; interests: string;
  directory_opt_in: number; show_city: number; dm_preference: string; typing_indicators: number; verified_badge: number;
  rules_accepted_at: string | null; onboarded_at: string | null; photo_media_id: string | null; updated_at: string;
}

export const AVATARS: Record<string, string> = { circle: "○", diamond: "◇", triangle: "△", moon: "☾", star: "✧", leaf: "❦" };
export const INTERESTS = ["Art", "Travel", "Wellness", "Entrepreneurship", "Literature", "Local experiences", "Yoga & movement", "Music", "Food & slow living", "Mindfulness"];

export const getUser = (id: string) => one<UserRow>("SELECT * FROM users WHERE id = ?", id);
export const findUserByEmail = (email: string) => one<UserRow>("SELECT * FROM users WHERE email = ?", email.trim().toLowerCase());
export const getProfile = (id: string) => one<ProfileRow>("SELECT * FROM user_profiles WHERE user_id = ?", id);

export function recordConsent(userId: string | null, email: string | null, kind: string, granted: boolean, source: string) {
  insert("consent_records", { id: newId("cns"), user_id: userId, email, kind, granted, source, created_at: clock.iso() });
}

export function createUser(input: { email: string; password: string; displayName: string; verified?: boolean; source?: string }): UserRow {
  const now = clock.iso();
  const id = newId("usr");
  tx(() => {
    insert("users", {
      id, email: input.email.trim().toLowerCase(), password_hash: hashPassword(input.password),
      email_verified_at: input.verified ? now : null, status: "active", created_at: now, updated_at: now,
    });
    insert("user_profiles", { user_id: id, display_name: input.displayName.trim().slice(0, 60) || "Member", updated_at: now });
    recordConsent(id, input.email, "terms", true, input.source ?? "signup");
    recordConsent(id, input.email, "privacy", true, input.source ?? "signup");
  });
  return getUser(id)!;
}

export function buildAuthUser(user: UserRow): AuthUser {
  const profile = getProfile(user.id);
  const { roles, caps } = staffAccess(user.id);
  return {
    id: user.id,
    email: user.email,
    emailVerified: Boolean(user.email_verified_at),
    status: user.status,
    displayName: profile?.display_name ?? "Member",
    avatar: profile?.avatar ?? "circle",
    onboarded: Boolean(profile?.onboarded_at),
    roles,
    caps,
    isStaff: roles.length > 0,
    mfaEnabled: Boolean(user.mfa_enabled_at),
    photo: mediaUrlById(profile?.photo_media_id),
  };
}

// ---- sessions ----
export function createSession(userId: string, meta: { ip?: string; userAgent?: string; mfaVerified?: boolean }): string {
  const token = randomToken(32);
  const now = clock.iso();
  insert("auth_sessions", {
    id: newId("ses"), user_id: userId, token_hash: sha256(token), mfa_verified_at: meta.mfaVerified ? now : null,
    ip: meta.ip ?? null, user_agent: (meta.userAgent ?? "").slice(0, 300), created_at: now, last_seen_at: now,
    expires_at: addDays(now, config.sessionDays), revoked_at: null,
  });
  run("UPDATE users SET last_login_at = ? WHERE id = ?", now, userId);
  return token;
}

export function loadSession(token: string): { session: SessionInfo; user: UserRow } | null {
  if (!token || token.length > 200) return null;
  const s = one<{ id: string; user_id: string; mfa_verified_at: string | null; last_seen_at: string; expires_at: string; revoked_at: string | null }>(
    "SELECT id, user_id, mfa_verified_at, last_seen_at, expires_at, revoked_at FROM auth_sessions WHERE token_hash = ?", sha256(token),
  );
  if (!s || s.revoked_at || s.expires_at <= clock.iso()) return null;
  const user = getUser(s.user_id);
  if (!user || user.status !== "active") return null;
  // Sliding expiry: active sessions stay signed in; idle ones lapse after config.sessionDays.
  if (clock.ms() - Date.parse(s.last_seen_at) > 5 * 60_000) run("UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?", clock.iso(), addDays(clock.iso(), config.sessionDays), s.id);
  return { session: { id: s.id, mfaVerified: Boolean(s.mfa_verified_at) }, user };
}

export function markSessionMfa(sessionId: string) {
  run("UPDATE auth_sessions SET mfa_verified_at = ? WHERE id = ?", clock.iso(), sessionId);
}

export function revokeSession(sessionId: string) {
  run("UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", clock.iso(), sessionId);
}

export function revokeAllSessions(userId: string, exceptSessionId?: string) {
  run("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?", clock.iso(), userId, exceptSessionId ?? "");
  bus.emitEvent("user:sessions-revoked", userId);
}

export function listSessions(userId: string) {
  return all<{ id: string; ip: string; user_agent: string; created_at: string; last_seen_at: string }>(
    "SELECT id, ip, user_agent, created_at, last_seen_at FROM auth_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC",
    userId, clock.iso(),
  );
}

// ---- single-use tokens (email verification, password reset) ----
export function issueToken(userId: string, purpose: "verify_email" | "reset_password", ttlMs: number): string {
  const token = randomToken(32);
  run("UPDATE verification_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND used_at IS NULL", clock.iso(), userId, purpose);
  insert("verification_tokens", { id: newId("vtk"), user_id: userId, purpose, token_hash: sha256(token), expires_at: addMs(clock.iso(), ttlMs), used_at: null, created_at: clock.iso() });
  return token;
}

export function consumeToken(token: string, purpose: string): string | null {
  const row = one<{ id: string; user_id: string; expires_at: string; used_at: string | null; purpose: string }>(
    "SELECT * FROM verification_tokens WHERE token_hash = ?", sha256(token ?? ""),
  );
  if (!row || row.purpose !== purpose || row.used_at || row.expires_at <= clock.iso()) return null;
  run("UPDATE verification_tokens SET used_at = ? WHERE id = ?", clock.iso(), row.id);
  return row.user_id;
}

export function setPassword(userId: string, password: string) {
  update("users", userId, { password_hash: hashPassword(password), updated_at: clock.iso() });
}

// ---- privacy: export & erasure ----
export function exportUserData(userId: string) {
  const user = getUser(userId);
  if (!user) return null;
  const { password_hash: _p, mfa_secret: _m, ...safeUser } = user;
  return {
    exported_at: clock.iso(),
    user: safeUser,
    profile: getProfile(userId),
    subscriptions: all("SELECT id, plan_id, status, interval, source, current_period_start, current_period_end, cancel_at_period_end, created_at FROM subscriptions WHERE user_id = ?", userId),
    payments: all("SELECT id, kind, amount, currency, status, method, created_at FROM payments WHERE user_id = ?", userId),
    invoices: all("SELECT number, kind, total, currency, issued_at FROM invoices WHERE user_id = ?", userId),
    orders: all("SELECT number, status, total, created_at FROM orders WHERE user_id = ?", userId),
    bookings: all("SELECT b.status, b.guests, b.created_at, e.title, e.starts_at FROM bookings b JOIN events e ON e.id = b.event_id WHERE b.user_id = ?", userId),
    posts: all("SELECT id, body, status, created_at FROM posts WHERE author_id = ?", userId),
    messages: all("SELECT id, room_id, body, status, created_at FROM messages WHERE user_id = ?", userId),
    consents: all("SELECT kind, granted, source, created_at FROM consent_records WHERE user_id = ?", userId),
    sanctions: all("SELECT type, scope, reason, expires_at, created_at, revoked_at FROM sanctions WHERE user_id = ?", userId),
    support_tickets: all("SELECT number, kind, subject, status, created_at FROM support_tickets WHERE user_id = ?", userId),
  };
}

/**
 * Erasure: removes personal data and user-generated content but keeps financial records
 * (invoices, ledger) that must be retained for tax law, de-identified.
 */
export function eraseUser(userId: string, actorId: string | null) {
  const now = clock.iso();
  tx(() => {
    run("UPDATE users SET email = ?, password_hash = 'erased', mfa_secret = NULL, mfa_enabled_at = NULL, status = 'erased', updated_at = ? WHERE id = ?", `erased+${userId}@kuhu.invalid`, now, userId);
    run("UPDATE user_profiles SET display_name = 'Former member', bio = '', city = '', interests = '[]', directory_opt_in = 0, updated_at = ? WHERE user_id = ?", now, userId);
    run("UPDATE messages SET body = '[removed]', status = 'removed' WHERE user_id = ?", userId);
    run("UPDATE posts SET body = '[removed]', status = 'removed' WHERE author_id = ?", userId);
    run("UPDATE invoices SET billing_name = 'Erased', billing_email = '' WHERE user_id = ?", userId);
    run("UPDATE newsletter_subscribers SET email = ?, unsubscribed_at = ? WHERE user_id = ?", `erased+${userId}@kuhu.invalid`, now, userId);
    run("DELETE FROM user_roles WHERE user_id = ?", userId);
    run("DELETE FROM cart_items WHERE user_id = ?", userId);
    run("UPDATE subscriptions SET status = 'canceled', canceled_at = ?, updated_at = ? WHERE user_id = ? AND status IN ('pending','trialing','active','past_due')", now, now, userId);
    run("UPDATE data_requests SET status = 'completed', completed_at = ?, handled_by = ? WHERE user_id = ? AND type = 'erasure' AND status = 'pending'", now, actorId, userId);
    audit(actorId, "member.erased", { type: "user", id: userId });
  });
  revokeAllSessions(userId);
  bus.emitEvent("entitlements:changed", userId);
}
