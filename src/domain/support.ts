import { all, insert, nextCounter, one, parseJson, tx, update } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { notify, sendEmail } from "./notify.ts";

export type TicketKind = "contact" | "consultation" | "concierge" | "career" | "support" | "partner";
export interface TicketRow {
  id: string; number: string; user_id: string | null; email: string; name: string; kind: TicketKind; subject: string; body: string;
  meta: string; status: "open" | "in_progress" | "resolved" | "closed"; assigned_to: string | null; created_at: string; updated_at: string;
}

export const KIND_LABEL: Record<TicketKind, string> = { contact: "Contact", consultation: "Consultation", concierge: "Concierge", career: "Careers", support: "Support", partner: "Partnership" };

export function createTicket(input: { kind: TicketKind; userId?: string | null; email: string; name: string; subject: string; body: string; meta?: Record<string, unknown> }): TicketRow {
  const t = tx(() => {
    const id = newId("tkt");
    const number = `T-${String(nextCounter("ticket")).padStart(6, "0")}`;
    insert("support_tickets", {
      id, number, user_id: input.userId ?? null, email: input.email.trim().toLowerCase(), name: input.name.slice(0, 120), kind: input.kind,
      subject: input.subject.slice(0, 200), body: input.body.slice(0, 5000), meta: JSON.stringify(input.meta ?? {}), status: "open",
      created_at: clock.iso(), updated_at: clock.iso(),
    });
    return one<TicketRow>("SELECT * FROM support_tickets WHERE id = ?", id)!;
  });
  sendEmail(t.email, `We've received your ${KIND_LABEL[t.kind].toLowerCase()} request (${t.number})`,
    `Thank you${t.name ? `, ${t.name}` : ""}. Your reference is ${t.number}. A member of the KUHU team will reply personally.`, "ticket_received");
  return t;
}

export const getTicket = (id: string) => one<TicketRow>("SELECT * FROM support_tickets WHERE id = ?", id);
export const ticketMeta = (t: TicketRow) => parseJson<Record<string, string>>(t.meta, {});
export const ticketReplies = (id: string) =>
  all<{ id: string; body: string; internal: number; created_at: string; author: string | null }>(
    "SELECT r.id, r.body, r.internal, r.created_at, p.display_name AS author FROM ticket_replies r LEFT JOIN user_profiles p ON p.user_id = r.author_id WHERE r.ticket_id = ? ORDER BY r.created_at", id,
  );

export function replyToTicket(ticketId: string, actorId: string, body: string, internal: boolean, status?: TicketRow["status"]) {
  const t = getTicket(ticketId)!;
  insert("ticket_replies", { id: newId("trp"), ticket_id: ticketId, author_id: actorId, body: body.slice(0, 5000), internal, created_at: clock.iso() });
  update("support_tickets", ticketId, { status: status ?? (t.status === "open" ? "in_progress" : t.status), assigned_to: t.assigned_to ?? actorId, updated_at: clock.iso() });
  audit(actorId, "ticket.replied", { type: "ticket", id: ticketId }, { meta: { internal, status } });
  if (!internal) {
    sendEmail(t.email, `Re: ${t.subject} (${t.number})`, body, "ticket_reply");
    if (t.user_id) notify(t.user_id, { type: "support", title: `Reply from KUHU care (${t.number})`, body: body.slice(0, 160), link: t.kind === "concierge" ? "/concierge" : "/notifications" });
  }
}

export const ticketsFor = (userId: string, kind?: TicketKind) =>
  all<TicketRow>(`SELECT * FROM support_tickets WHERE user_id = ? ${kind ? "AND kind = ?" : ""} ORDER BY created_at DESC`, userId, ...(kind ? [kind] : []));
