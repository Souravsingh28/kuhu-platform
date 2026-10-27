import { config, runtime } from "../config.ts";
import { insert, one, run } from "../db/index.ts";
import { bus } from "../lib/bus.ts";
import { clock } from "../lib/clock.ts";
import { newId } from "../lib/security.ts";

/** In-app notification + realtime push. */
export function notify(userId: string, n: { type: string; title: string; body?: string; link?: string }) {
  const row = { id: newId("ntf"), user_id: userId, type: n.type, title: n.title, body: n.body ?? "", link: n.link ?? null, read_at: null, created_at: clock.iso() };
  insert("notifications", row);
  bus.emitEvent("notification", userId, { ...row, unread: unreadCount(userId) });
}

export const unreadCount = (userId: string) =>
  one<{ n: number }>("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL", userId)?.n ?? 0;

export function markAllRead(userId: string) {
  run("UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL", clock.iso(), userId);
}

/**
 * Transactional email. Messages are written to the outbox table; in development they are
 * readable at /dev/mailbox. Plug a provider (SES, Postmark, Mailgun…) into deliver().
 */
export function sendEmail(to: string, subject: string, text: string, template = "") {
  const footer = `\n\n—\nKUHU · Private society\n${runtime.baseUrl}`;
  insert("email_outbox", { id: newId("eml"), to_email: to, subject, body_text: text + footer, template, status: "sent", created_at: clock.iso() });
  if (!config.isTest && !config.isProd) console.log(`[mail] → ${to}: ${subject}`);
}

export const absoluteUrl = (path: string) => `${runtime.baseUrl}${path}`;
