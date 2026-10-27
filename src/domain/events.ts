import { all, insert, one, run, tx, update } from "../db/index.ts";
import { addMs, clock, monthStartIst } from "../lib/clock.ts";
import { fmtLongDateTime } from "../lib/format.ts";
import { newId, shortCode } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { featureLimit, hasFeature, type Entitlements } from "./entitlements.ts";
import { notify } from "./notify.ts";

export interface EventRow {
  id: string; slug: string; title: string; summary: string; description: string;
  kind: "event" | "class" | "circle" | "consultation" | "retreat" | "salon"; mode: "in_person" | "online"; location: string;
  online_url: string; host_name: string; city: string; starts_at: string; ends_at: string; capacity: number | null; price: number;
  guest_allowance: number; cancel_cutoff_hours: number; public_teaser: number; symbol: string; status: "draft" | "published" | "canceled";
  reminder_sent_at: string | null; image_media_id: string | null; created_at: string; updated_at: string;
}
export interface BookingRow {
  id: string; event_id: string; user_id: string; status: "confirmed" | "waitlisted" | "canceled"; guests: number; code: string;
  checked_in_at: string | null; checked_in_by: string | null; canceled_at: string | null; created_at: string; updated_at: string;
}

export const KIND_LABEL: Record<EventRow["kind"], string> = { event: "Gathering", class: "Class", circle: "Circle session", consultation: "Consultation", retreat: "Retreat", salon: "Private salon" };

export const getEvent = (id: string) => one<EventRow>("SELECT * FROM events WHERE id = ?", id);
export const getEventBySlug = (slug: string) => one<EventRow>("SELECT * FROM events WHERE slug = ?", slug);
export const eventPlanIds = (id: string) => all<{ plan_id: string }>("SELECT plan_id FROM event_plan_access WHERE event_id = ?", id).map((r) => r.plan_id);
export const bookingFor = (eventId: string, userId: string) => one<BookingRow>("SELECT * FROM bookings WHERE event_id = ? AND user_id = ?", eventId, userId);

export function upcomingEvents(opts: { publicOnly?: boolean; limit?: number; kind?: string } = {}) {
  return all<EventRow>(
    `SELECT * FROM events WHERE status = 'published' AND ends_at > ? ${opts.publicOnly ? "AND public_teaser = 1" : ""} ${opts.kind ? "AND kind = ?" : ""} ORDER BY starts_at LIMIT ${opts.limit ?? 50}`,
    clock.iso(), ...(opts.kind ? [opts.kind] : []),
  );
}

export function seatsTaken(eventId: string) {
  return one<{ n: number }>("SELECT COALESCE(SUM(1 + guests), 0) AS n FROM bookings WHERE event_id = ? AND status = 'confirmed'", eventId)?.n ?? 0;
}

export function bookingsThisMonth(userId: string) {
  return one<{ n: number }>("SELECT COUNT(*) AS n FROM bookings WHERE user_id = ? AND status != 'canceled' AND created_at >= ?", userId, monthStartIst())?.n ?? 0;
}

export function eventAccess(viewer: { id: string } | null, ent: Entitlements, ev: EventRow): { canBook: boolean; reason: string; remainingThisMonth: number | null } {
  const limit = featureLimit(ent, "events");
  const remaining = viewer && limit !== null ? Math.max(0, limit - bookingsThisMonth(viewer.id)) : null;
  const no = (reason: string) => ({ canBook: false, reason, remainingThisMonth: remaining });
  if (!viewer) return no("Sign in as a member to reserve.");
  if (ev.status !== "published") return no("This event is not open for booking.");
  if (ev.starts_at <= clock.iso()) return no("This event has already started.");
  if (!hasFeature(ent, "events")) return no("Event bookings are included with KUHU membership.");
  const plans = eventPlanIds(ev.id);
  if (plans.length && !plans.some((p) => ent.planIds.includes(p))) return no("This experience is reserved for other membership tiers.");
  if (remaining !== null && remaining <= 0) return no(`You've used all ${limit} bookings included this month.`);
  return { canBook: true, reason: "", remainingThisMonth: remaining };
}

export function bookEvent(viewer: { id: string }, ent: Entitlements, ev: EventRow, guests: number): BookingRow {
  return tx(() => {
    const existing = bookingFor(ev.id, viewer.id);
    if (existing && existing.status !== "canceled") return existing;
    const a = eventAccess(viewer, ent, ev);
    if (!a.canBook) throw new Error(a.reason);
    guests = Math.max(0, Math.min(ev.guest_allowance, guests));
    const fits = ev.capacity === null || seatsTaken(ev.id) + 1 + guests <= ev.capacity;
    const status = fits ? "confirmed" : "waitlisted";
    const now = clock.iso();
    if (existing) update("bookings", existing.id, { status, guests, canceled_at: null, created_at: now, updated_at: now });
    else insert("bookings", { id: newId("bkg"), event_id: ev.id, user_id: viewer.id, status, guests, code: shortCode(8), created_at: now, updated_at: now });
    const b = bookingFor(ev.id, viewer.id)!;
    notify(viewer.id, {
      type: "booking", title: status === "confirmed" ? `You're booked: ${ev.title}` : `You're on the waitlist: ${ev.title}`,
      body: fmtLongDateTime(ev.starts_at), link: `/calendar/${ev.slug}`,
    });
    return b;
  });
}

export function cancelBooking(userId: string, ev: EventRow, opts: { force?: boolean } = {}) {
  const b = bookingFor(ev.id, userId);
  if (!b || b.status === "canceled") throw new Error("No booking to cancel.");
  const cutoff = addMs(ev.starts_at, -ev.cancel_cutoff_hours * 3_600_000);
  if (!opts.force && b.status === "confirmed" && clock.iso() > cutoff) throw new Error(`Cancellations close ${ev.cancel_cutoff_hours} hours before the start. Please contact KUHU care.`);
  tx(() => {
    update("bookings", b.id, { status: "canceled", canceled_at: clock.iso(), updated_at: clock.iso() });
    if (b.status === "confirmed") promoteWaitlist(ev);
  });
}

/** Fills freed seats from the waitlist in booking order. */
export function promoteWaitlist(ev: EventRow) {
  for (const w of all<BookingRow>("SELECT * FROM bookings WHERE event_id = ? AND status = 'waitlisted' ORDER BY created_at", ev.id)) {
    if (ev.capacity !== null && seatsTaken(ev.id) + 1 + w.guests > ev.capacity) break;
    update("bookings", w.id, { status: "confirmed", updated_at: clock.iso() });
    notify(w.user_id, { type: "booking", title: `A place opened up: ${ev.title}`, body: `You're confirmed for ${fmtLongDateTime(ev.starts_at)}.`, link: `/calendar/${ev.slug}` });
  }
}

export function checkIn(code: string, actorId: string): { ok: boolean; message: string; booking?: BookingRow; event?: EventRow } {
  const b = one<BookingRow>("SELECT * FROM bookings WHERE code = ?", code.trim().toUpperCase());
  if (!b) return { ok: false, message: "No booking matches that code." };
  const ev = getEvent(b.event_id)!;
  if (b.status !== "confirmed") return { ok: false, message: `This booking is ${b.status}.`, booking: b, event: ev };
  if (b.checked_in_at) return { ok: false, message: `Already checked in at ${new Date(b.checked_in_at).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" })}.`, booking: b, event: ev };
  update("bookings", b.id, { checked_in_at: clock.iso(), checked_in_by: actorId, updated_at: clock.iso() });
  audit(actorId, "event.checkin", { type: "booking", id: b.id });
  return { ok: true, message: "Checked in.", booking: bookingFor(ev.id, b.user_id), event: ev };
}

export function attendees(eventId: string) {
  return all<BookingRow & { display_name: string; email: string }>(
    "SELECT b.*, p.display_name, u.email FROM bookings b JOIN user_profiles p ON p.user_id = b.user_id JOIN users u ON u.id = b.user_id WHERE b.event_id = ? ORDER BY b.status, b.created_at", eventId,
  );
}

export function bookingsFor(userId: string, which: "upcoming" | "past") {
  const op = which === "upcoming" ? ">" : "<=";
  return all<BookingRow & { title: string; slug: string; starts_at: string; ends_at: string; location: string; mode: string; symbol: string; kind: string }>(
    `SELECT b.*, e.title, e.slug, e.starts_at, e.ends_at, e.location, e.mode, e.symbol, e.kind FROM bookings b JOIN events e ON e.id = b.event_id
      WHERE b.user_id = ? AND b.status != 'canceled' AND e.ends_at ${op} ? ORDER BY e.starts_at ${which === "upcoming" ? "ASC" : "DESC"}`, userId, clock.iso(),
  );
}

export function cancelEvent(ev: EventRow, actorId: string, reason: string) {
  tx(() => {
    update("events", ev.id, { status: "canceled", updated_at: clock.iso() });
    for (const b of all<BookingRow>("SELECT * FROM bookings WHERE event_id = ? AND status != 'canceled'", ev.id)) {
      update("bookings", b.id, { status: "canceled", canceled_at: clock.iso(), updated_at: clock.iso() });
      notify(b.user_id, { type: "booking", title: `Canceled: ${ev.title}`, body: reason || "We're sorry — this experience has been canceled.", link: "/calendar" });
    }
    audit(actorId, "event.canceled", { type: "event", id: ev.id }, { meta: { reason } });
  });
}

/** Reminder job: notify confirmed attendees ~24h before start. */
export function sendEventReminders() {
  const soon = addMs(clock.iso(), 24 * 3_600_000);
  for (const ev of all<EventRow>("SELECT * FROM events WHERE status = 'published' AND reminder_sent_at IS NULL AND starts_at > ? AND starts_at <= ?", clock.iso(), soon)) {
    for (const b of all<{ user_id: string }>("SELECT user_id FROM bookings WHERE event_id = ? AND status = 'confirmed'", ev.id)) {
      notify(b.user_id, { type: "reminder", title: `Tomorrow: ${ev.title}`, body: `${fmtLongDateTime(ev.starts_at)} · ${ev.mode === "online" ? "Online" : ev.location}`, link: `/calendar/${ev.slug}` });
    }
    run("UPDATE events SET reminder_sent_at = ? WHERE id = ?", clock.iso(), ev.id);
  }
}
