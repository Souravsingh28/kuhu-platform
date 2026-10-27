import { all, insert, one, parseJson, run, tx, update } from "../db/index.ts";
import { bus } from "../lib/bus.ts";
import { addMs, clock } from "../lib/clock.ts";
import { fmtDateTime } from "../lib/format.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { invalidateEntitlements } from "./entitlements.ts";
import { notify } from "./notify.ts";
import { getSetting } from "./settings.ts";
import { revokeAllSessions } from "./users.ts";

/*
 * Keyword filtering is a first line of defence, not a guarantee: misspellings, images, coded
 * language and context still need human moderators, and false positives need an appeal path.
 */
export type RuleAction = "warn" | "mask" | "block" | "review" | "mute" | "allow";
export interface KeywordRule {
  id: string; label: string; pattern: string; match_type: "exact" | "normalized" | "phrase" | "regex";
  severity: "low" | "medium" | "high"; action: RuleAction; active: number; hits: number;
}

const ACTION_RANK: Record<string, number> = { allow: 0, warn: 1, mask: 2, review: 3, block: 4, mute: 5 };
const LEET: Record<string, string> = { "0": "o", "1": "i", "!": "i", "3": "e", "4": "a", "@": "a", "5": "s", "$": "s", "7": "t", "8": "b", "+": "t" };
export const MAX_SCAN_LENGTH = 4000;

/** Lowercase, strip diacritics and zero-width characters, undo common leetspeak, collapse letter runs. */
export function normalize(text: string): string {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[​-‏⁠﻿]/g, "").toLowerCase()
    .replace(/[0134578@$!+]/g, (c) => LEET[c] ?? c)
    .replace(/(\p{L})\1{2,}/gu, "$1");
}
/** Normalized text with all separators removed: catches "b.a.d" and "b a d". */
const squash = (text: string) => normalize(text).replace(/[^\p{L}\p{N}]+/gu, "");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Rejects patterns likely to cause catastrophic backtracking. */
export function regexProblem(pattern: string): string | null {
  if (pattern.length > 200) return "Regex is limited to 200 characters.";
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return "Nested quantifiers are not allowed (risk of runaway matching).";
  if (/\\\d/.test(pattern)) return "Back-references are not allowed.";
  try { new RegExp(pattern, "iu"); } catch (e) { return `Invalid regex: ${(e as Error).message}`; }
  return null;
}

let ruleCache: KeywordRule[] | null = null;
export const invalidateRules = () => { ruleCache = null; };
const activeRules = () => (ruleCache ??= all<KeywordRule>("SELECT * FROM keyword_rules WHERE active = 1"));

const terms = (pattern: string) => pattern.split("|").map((t) => t.trim()).filter(Boolean);

export interface Evaluation {
  action: Exclude<RuleAction, "allow"> | "allow";
  matches: { ruleId: string; label: string; severity: string; action: RuleAction }[];
  masked: string;
}

export function evaluateText(input: string, rules: KeywordRule[] = activeRules()): Evaluation {
  let text = input.slice(0, MAX_SCAN_LENGTH);
  // Allow-list: remove approved terms before matching (e.g. place names containing blocked substrings).
  for (const r of rules.filter((r) => r.action === "allow")) {
    for (const t of terms(r.pattern)) text = text.replace(new RegExp(escapeRe(t), "giu"), (m) => " ".repeat(m.length));
  }
  const norm = normalize(text);
  const squashed = squash(text);
  const matches: Evaluation["matches"] = [];
  const maskRegexes: RegExp[] = [];
  const maskTerms: string[] = [];

  for (const r of rules) {
    if (r.action === "allow") continue;
    let hit = false;
    if (r.match_type === "regex") {
      if (regexProblem(r.pattern)) continue;
      const re = new RegExp(r.pattern, "giu");
      if (re.test(text)) { hit = true; maskRegexes.push(new RegExp(r.pattern, "giu")); }
    } else {
      for (const t of terms(r.pattern)) {
        if (r.match_type === "exact") {
          const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t)}(?![\\p{L}\\p{N}])`, "giu");
          if (re.test(text)) { hit = true; maskRegexes.push(new RegExp(re.source, "giu")); }
        } else if (r.match_type === "phrase") {
          const re = new RegExp(escapeRe(t).replace(/\s+/g, "\\s+"), "giu");
          if (re.test(text) || norm.includes(normalize(t))) { hit = true; maskRegexes.push(new RegExp(re.source, "giu")); }
        } else {
          const nt = normalize(t);
          const st = squash(t);
          const wordRe = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(nt)}(?![\\p{L}\\p{N}])`, "u");
          if (wordRe.test(norm) || (st.length >= 4 && squashed.includes(st))) {
            hit = true;
            maskTerms.push(st); // mask any original token whose normalized form contains the term
          }
        }
      }
    }
    if (hit) matches.push({ ruleId: r.id, label: r.label, severity: r.severity, action: r.action });
  }

  let masked = input;
  for (const re of maskRegexes) masked = masked.replace(re, (m) => "•".repeat(m.length));
  if (maskTerms.length) {
    masked = masked.replace(/\S+/gu, (tok) => (maskTerms.some((t) => squash(tok).includes(t)) ? "•".repeat(tok.length) : tok));
  }
  const action = matches.reduce<Evaluation["action"]>((best, m) => (ACTION_RANK[m.action] > ACTION_RANK[best] ? (m.action as Evaluation["action"]) : best), "allow");
  return { action, matches, masked };
}

// ---------------- sanctions ----------------
export interface SanctionRow { id: string; user_id: string; type: "warning" | "mute" | "suspension" | "ban"; scope: string; reason: string; report_id: string | null; expires_at: string | null; created_by: string | null; created_at: string; revoked_at: string | null }

export function activeSanctions(userId: string) {
  return all<SanctionRow>("SELECT * FROM sanctions WHERE user_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND type != 'warning' ORDER BY created_at DESC", userId, clock.iso());
}

/** Evaluated from the database on every action, so switching devices or sockets cannot bypass it. */
export function postingBlock(userId: string, roomId?: string): { blocked: boolean; until: string | null; reason: string } {
  for (const s of activeSanctions(userId)) {
    if (s.scope !== "global" && s.scope !== `room:${roomId}`) continue;
    return { blocked: true, until: s.expires_at, reason: s.type === "mute" ? "muted" : s.type };
  }
  return { blocked: false, until: null, reason: "" };
}

export function applySanction(input: { userId: string; type: SanctionRow["type"]; scope?: string; minutes?: number | null; reason: string; actorId: string | null; reportId?: string | null }) {
  const id = newId("snc");
  const expires = input.minutes ? addMs(clock.iso(), input.minutes * 60_000) : null;
  tx(() => {
    insert("sanctions", { id, user_id: input.userId, type: input.type, scope: input.scope ?? "global", reason: input.reason, report_id: input.reportId ?? null, expires_at: expires, created_by: input.actorId, created_at: clock.iso() });
    if (input.type === "ban") update("users", input.userId, { status: "suspended", updated_at: clock.iso() });
    audit(input.actorId, `sanction.${input.type}`, { type: "user", id: input.userId }, { meta: { scope: input.scope ?? "global", minutes: input.minutes ?? null, reason: input.reason } });
  });
  if (input.type === "ban") revokeAllSessions(input.userId);
  invalidateEntitlements(input.userId);
  const what = { warning: "You received a community warning", mute: "You have been muted", suspension: "Community access suspended", ban: "Account suspended" }[input.type];
  if (input.type !== "ban") notify(input.userId, {
    type: "moderation", title: what,
    body: `${input.reason}${expires ? ` Until ${fmtDateTime(expires)}.` : ""} You can appeal this decision.`, link: "/appeals",
  });
  return id;
}

export function revokeSanction(id: string, actorId: string) {
  const s = one<SanctionRow>("SELECT * FROM sanctions WHERE id = ?", id);
  if (!s || s.revoked_at) return;
  tx(() => {
    update("sanctions", id, { revoked_at: clock.iso(), revoked_by: actorId });
    if (s.type === "ban") update("users", s.user_id, { status: "active", updated_at: clock.iso() });
    audit(actorId, "sanction.revoked", { type: "user", id: s.user_id }, { meta: { sanctionId: id } });
  });
  invalidateEntitlements(s.user_id);
}

/** Records a filter hit and escalates repeated blocked attempts into temporary mutes. */
export function recordFilterHit(userId: string, context: string, ev: Evaluation, snippet: string) {
  const id = newId("mev");
  insert("moderation_events", { id, user_id: userId, context, action: ev.action, rule_ids: JSON.stringify(ev.matches.map((m) => m.ruleId)), snippet: snippet.slice(0, 500), created_at: clock.iso() });
  for (const m of ev.matches) run("UPDATE keyword_rules SET hits = hits + 1 WHERE id = ?", m.ruleId);
  let muted: string | null = null;
  if (ev.action === "mute") {
    const prior = one<{ n: number }>("SELECT COUNT(*) AS n FROM sanctions WHERE user_id = ? AND type = 'mute' AND created_by IS NULL AND created_at > ?", userId, addMs(clock.iso(), -7 * 86_400_000))?.n ?? 0;
    const minutes = Math.min(24 * 60, getSetting("auto_mute_minutes") * 2 ** prior);
    applySanction({ userId, type: "mute", minutes, reason: "Automatic mute: message matched a high-severity community rule.", actorId: null });
    muted = addMs(clock.iso(), minutes * 60_000);
  } else if (ev.action === "block") {
    const recent = one<{ n: number }>("SELECT COUNT(*) AS n FROM moderation_events WHERE user_id = ? AND action IN ('block','mute') AND created_at > ?", userId, addMs(clock.iso(), -86_400_000))?.n ?? 0;
    if (recent >= getSetting("auto_mute_after_blocks")) {
      const minutes = getSetting("auto_mute_minutes");
      applySanction({ userId, type: "mute", minutes, reason: "Automatic mute after repeated blocked messages.", actorId: null });
      muted = addMs(clock.iso(), minutes * 60_000);
    }
  }
  return { eventId: id, muted };
}

// ---------------- reports & evidence ----------------
export function snapshotEvidence(targetType: string, targetId: string): { evidence: Record<string, unknown>; targetUserId: string | null } {
  if (targetType === "message") {
    const m = one<{ id: string; room_id: string; user_id: string; body: string; created_at: string; status: string }>("SELECT * FROM messages WHERE id = ?", targetId);
    if (!m) return { evidence: {}, targetUserId: null };
    const context = all("SELECT m.id, m.user_id, p.display_name, m.body, m.created_at FROM messages m JOIN user_profiles p ON p.user_id = m.user_id WHERE m.room_id = ? AND m.created_at <= ? ORDER BY m.created_at DESC LIMIT 6", m.room_id, m.created_at).reverse();
    const room = one<{ name: string; slug: string }>("SELECT name, slug FROM rooms WHERE id = ?", m.room_id);
    return { evidence: { captured_at: clock.iso(), message: m, room, context }, targetUserId: m.user_id };
  }
  if (targetType === "post") {
    const p = one<{ id: string; author_id: string; body: string; created_at: string; circle_id: string | null }>("SELECT * FROM posts WHERE id = ?", targetId);
    return p ? { evidence: { captured_at: clock.iso(), post: p }, targetUserId: p.author_id } : { evidence: {}, targetUserId: null };
  }
  const prof = one<{ user_id: string; display_name: string; bio: string }>("SELECT user_id, display_name, bio FROM user_profiles WHERE user_id = ?", targetId);
  return { evidence: { captured_at: clock.iso(), profile: prof }, targetUserId: prof?.user_id ?? null };
}

export function createReport(input: { reporterId: string | null; targetType: "message" | "post" | "user"; targetId: string; reason: string; details?: string; source?: "member" | "filter" | "staff" }) {
  const dup = input.reporterId && one("SELECT 1 FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'", input.reporterId, input.targetType, input.targetId);
  if (dup) return null;
  const { evidence, targetUserId } = snapshotEvidence(input.targetType, input.targetId);
  const id = newId("rpt");
  insert("reports", {
    id, reporter_id: input.reporterId, target_type: input.targetType, target_id: input.targetId, target_user_id: targetUserId,
    reason: input.reason.slice(0, 100), details: (input.details ?? "").slice(0, 2000), evidence: JSON.stringify(evidence),
    source: input.source ?? "member", status: "open", created_at: clock.iso(),
  });
  return id;
}

export function setContentStatus(targetType: string, targetId: string, status: "visible" | "removed" | "masked", masked?: string) {
  if (targetType === "message") {
    const m = one<{ room_id: string }>("SELECT room_id FROM messages WHERE id = ?", targetId);
    if (!m) return;
    if (masked !== undefined) run("UPDATE messages SET status = ?, body = ? WHERE id = ?", status, masked, targetId);
    else run("UPDATE messages SET status = ? WHERE id = ?", status, targetId);
    const msg = one<Record<string, unknown>>("SELECT * FROM messages WHERE id = ?", targetId)!;
    bus.emitEvent("room:message-updated", m.room_id, msg);
  } else if (targetType === "post") {
    run("UPDATE posts SET status = ? WHERE id = ?", status, targetId);
  }
}

export function resolveReport(reportId: string, actorId: string, outcome: "actioned" | "dismissed", resolution: string) {
  update("reports", reportId, { status: outcome, resolution, resolved_by: actorId, resolved_at: clock.iso() });
  audit(actorId, `report.${outcome}`, { type: "report", id: reportId }, { meta: { resolution } });
}

// ---------------- appeals ----------------
export function fileAppeal(userId: string, input: { sanctionId?: string; moderationEventId?: string; body: string }) {
  if (input.sanctionId && !one("SELECT 1 FROM sanctions WHERE id = ? AND user_id = ?", input.sanctionId, userId)) throw new Error("Sanction not found.");
  if (input.moderationEventId && !one("SELECT 1 FROM moderation_events WHERE id = ? AND user_id = ?", input.moderationEventId, userId)) throw new Error("Decision not found.");
  if (one("SELECT 1 FROM appeals WHERE user_id = ? AND status = 'open' AND (sanction_id = ? OR moderation_event_id = ?)", userId, input.sanctionId ?? "", input.moderationEventId ?? "")) throw new Error("You already have an open appeal for this decision.");
  const id = newId("apl");
  insert("appeals", { id, sanction_id: input.sanctionId ?? null, moderation_event_id: input.moderationEventId ?? null, user_id: userId, body: input.body.slice(0, 3000), status: "open", created_at: clock.iso() });
  return id;
}

export function decideAppeal(appealId: string, actorId: string, outcome: "upheld" | "overturned", note: string) {
  const a = one<{ id: string; user_id: string; sanction_id: string | null; moderation_event_id: string | null }>("SELECT * FROM appeals WHERE id = ?", appealId);
  if (!a) throw new Error("Appeal not found.");
  update("appeals", appealId, { status: outcome, outcome_note: note, decided_by: actorId, decided_at: clock.iso() });
  if (outcome === "overturned" && a.sanction_id) revokeSanction(a.sanction_id, actorId);
  if (outcome === "overturned" && a.moderation_event_id) {
    const ev = one<{ context: string }>("SELECT context FROM moderation_events WHERE id = ?", a.moderation_event_id);
    const [kind, id] = (ev?.context ?? "").split(":");
    if ((kind === "message" || kind === "post") && id) setContentStatus(kind, id, "visible");
  }
  audit(actorId, `appeal.${outcome}`, { type: "appeal", id: appealId }, { meta: { note } });
  notify(a.user_id, { type: "moderation", title: outcome === "overturned" ? "Your appeal was successful" : "Your appeal was reviewed", body: note || (outcome === "overturned" ? "The decision has been reversed." : "The original decision stands."), link: "/appeals" });
}

export function moderationHistory(userId: string) {
  return {
    sanctions: all<SanctionRow>("SELECT * FROM sanctions WHERE user_id = ? ORDER BY created_at DESC", userId),
    events: all<{ id: string; context: string; action: string; snippet: string; rule_ids: string; created_at: string }>("SELECT * FROM moderation_events WHERE user_id = ? ORDER BY created_at DESC LIMIT 50", userId)
      .map((e) => ({ ...e, rules: parseJson<string[]>(e.rule_ids, []) })),
    appeals: all<{ id: string; sanction_id: string | null; moderation_event_id: string | null; body: string; status: string; outcome_note: string; created_at: string }>("SELECT * FROM appeals WHERE user_id = ? ORDER BY created_at DESC", userId),
  };
}
