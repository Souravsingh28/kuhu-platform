import { all, insert, one, run, tx, update } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDateTime, fromLocalInput, money, parseMoney, slugify, toCsv, toLocalInput } from "../../lib/format.ts";
import { HttpError, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { attendees, cancelEvent, checkIn, eventPlanIds, getEvent, KIND_LABEL, promoteWaitlist, seatsTaken, type EventRow } from "../../domain/events.ts";
import { listPlans } from "../../domain/plans.ts";
import { mediaField } from "../../views/media.ts";
import { checkbox, csrf, field, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt } from "./kit.ts";

const evTabs = (active: string) => tabs([
  { href: "/admin/events", label: "Upcoming", active: active === "upcoming" },
  { href: "/admin/events?when=past", label: "Past", active: active === "past" },
  { href: "/admin/events/checkin", label: "Door check-in", active: active === "checkin" },
]);

export function registerAdminEvents(r: Router) {
  r.get("/admin/events", requireCap("events.write", "events.checkin"), (ctx) => {
    const past = ctx.query.get("when") === "past";
    const rows = all<EventRow>(`SELECT * FROM events WHERE ends_at ${past ? "<=" : ">"} ? ORDER BY starts_at ${past ? "DESC" : "ASC"} LIMIT 200`, clock.iso());
    adminView(ctx, "events", "Events & Sessions", html`${evTabs(past ? "past" : "upcoming")}
${table(["Event", "When", "Type", "Booked", "Waitlist", "Status", ""], rows.map((e) => {
      const wait = one<{ n: number }>("SELECT COUNT(*) AS n FROM bookings WHERE event_id = ? AND status = 'waitlisted'", e.id)?.n ?? 0;
      return [html`<strong>${e.symbol} ${e.title}</strong><span class="hint">${e.mode === "online" ? "Online" : e.location}</span>`, fmtDateTime(e.starts_at), KIND_LABEL[e.kind], e.capacity ? `${seatsTaken(e.id)} / ${e.capacity}` : seatsTaken(e.id), wait, statusPill(e.status), html`<a class="btn small" href="/admin/events/${e.id}">Manage</a>`];
    }), { empty: "No events." })}`,
    { sub: "Events, classes, circles, consultations, salons and retreats — with tier eligibility, capacity, waitlists and check-in.", actions: ctx.user!.caps.has("events.write") ? html`<a class="btn small primary" href="/admin/events/new">New event</a>` : null });
  });

  r.get("/admin/events/checkin", requireCap("events.checkin", "events.write"), (ctx) => {
    adminView(ctx, "events", "Door check-in", html`${evTabs("checkin")}
<form class="form-shell narrow" method="post" action="/admin/events/checkin">${csrf(ctx)}${field({ label: "Booking code", name: "code", required: true, autocomplete: "off", maxlength: 12, placeholder: "e.g. 7KQ2M9XA" })}<div class="form-actions"><button class="btn primary" type="submit">Check in</button></div></form>`, { sub: "Enter the code from the member's ticket (or scan it into this field)." });
  });

  r.post("/admin/events/checkin", requireCap("events.checkin", "events.write"), (ctx) => attempt(ctx, ctx.str("back", 200).startsWith("/admin") ? ctx.str("back", 200) : "/admin/events/checkin", () => {
    const res = checkIn(ctx.str("code", 20), ctx.user!.id);
    if (!res.ok) throw new Error(res.message);
    const name = one<{ display_name: string }>("SELECT display_name FROM user_profiles WHERE user_id = ?", res.booking!.user_id)?.display_name;
    return `${name} checked in to ${res.event!.title}${res.booking!.guests ? ` (+${res.booking!.guests} guest${res.booking!.guests > 1 ? "s" : ""})` : ""}.`;
  }));

  r.get("/admin/events/:id/attendees.csv", requireCap("events.write", "events.checkin"), (ctx) => {
    const e = getEvent(ctx.params.id);
    if (!e) throw new HttpError(404, "Event not found.");
    audit(ctx.user!.id, "event.attendees_exported", { type: "event", id: e.id });
    ctx.send(200, toCsv([["name", "email", "status", "guests", "code", "checked_in"], ...attendees(e.id).map((a) => [a.display_name, a.email, a.status, a.guests, a.code, a.checked_in_at ?? ""])]), "text/csv; charset=utf-8", { "Content-Disposition": `attachment; filename="${e.slug}-attendees.csv"` });
  });

  r.get("/admin/events/:id", requireCap("events.write", "events.checkin"), (ctx) => {
    const e = ctx.params.id === "new" ? null : getEvent(ctx.params.id);
    if (ctx.params.id !== "new" && !e) throw new HttpError(404, "Event not found.");
    const canWrite = ctx.user!.caps.has("events.write");
    const plans = e ? eventPlanIds(e.id) : [];
    const list = e ? attendees(e.id) : [];
    const attended = list.filter((a) => a.checked_in_at).length;
    adminView(ctx, "events", e ? e.title : "New event", html`${evTabs("upcoming")}
${canWrite ? html`<form class="form-shell wide" method="post" action="/admin/events/${e?.id ?? "new"}">${csrf(ctx)}<div class="form-grid">
  ${field({ label: "Title", name: "title", value: e?.title, required: true })}${field({ label: "Address (slug)", name: "slug", value: e?.slug })}
  ${field({ label: "Type", name: "kind", type: "select", value: e?.kind ?? "event", options: Object.entries(KIND_LABEL) as [string, string][] })}${field({ label: "Host", name: "host_name", value: e?.host_name ?? "KUHU Hosts" })}
  ${field({ label: "Summary", name: "summary", value: e?.summary, full: true })}${field({ label: "Description (Markdown)", name: "description", type: "textarea", rows: 6, value: e?.description, full: true })}
  ${field({ label: "Starts (IST)", name: "starts_at", type: "datetime-local", value: toLocalInput(e?.starts_at), required: true })}${field({ label: "Ends (IST)", name: "ends_at", type: "datetime-local", value: toLocalInput(e?.ends_at), required: true })}
  ${field({ label: "Format", name: "mode", type: "select", value: e?.mode ?? "in_person", options: [["in_person", "In person"], ["online", "Online"]] })}${field({ label: "City", name: "city", value: e?.city })}
  ${field({ label: "Venue / address (shown to members)", name: "location", value: e?.location })}${field({ label: "Online link (confirmed attendees only)", name: "online_url", type: "url", value: e?.online_url })}
  ${field({ label: "Capacity (blank = unlimited)", name: "capacity", type: "number", min: 1, value: e?.capacity ?? "" })}${field({ label: "Guests allowed per member", name: "guest_allowance", type: "number", min: 0, value: e?.guest_allowance ?? 0 })}
  ${field({ label: "Contribution (₹, payable at event)", name: "price", value: e ? e.price / 100 : 0 })}${field({ label: "Cancellation cut-off (hours)", name: "cancel_cutoff_hours", type: "number", min: 0, value: e?.cancel_cutoff_hours ?? 24 })}
  ${field({ label: "Symbol", name: "symbol", type: "select", value: e?.symbol ?? "○", options: ["○", "◇", "△", "☾", "✧", "✦", "❦"] })}
  ${mediaField({ name: "image_media_id", label: "Cover image", value: e?.image_media_id, folder: "Events" })}
  <div class="field full"><span class="label">Eligible tiers (none = every member with event bookings)</span><div class="chip-checks">${listPlans().map((p) => html`<label class="chip-check"><input type="checkbox" name="plans" value="${p.id}" ${plans.includes(p.id) ? raw("checked") : ""}><span>${p.label}</span></label>`)}</div></div>
</div>${checkbox("public_teaser", "Show a teaser on the public events page", e ? Boolean(e.public_teaser) : true)}
<div class="form-actions">${e && e.status !== "canceled" ? html`<button class="btn ghost" type="submit" formaction="/admin/events/${e.id}/cancel" data-confirm="Cancel this event and notify everyone booked?">Cancel event</button>` : ""}
  <button class="btn" type="submit" name="status" value="draft">Save as draft</button><button class="btn primary" type="submit" name="status" value="published">${e?.status === "published" ? "Save" : "Publish"}</button></div></form>` : ""}
${e ? html`<section class="panel"><div class="panel-head"><h2>Attendees · ${list.filter((a) => a.status === "confirmed").length} confirmed · ${attended} checked in</h2><a class="btn small ghost" href="/admin/events/${e.id}/attendees.csv">Export CSV</a></div>
  ${table(["Member", "Status", "Guests", "Code", "Check-in"], list.map((a) => [html`<a href="/admin/members/${a.user_id}">${a.display_name}</a><span class="hint">${a.email}</span>`, statusPill(a.status), a.guests, html`<code>${a.code}</code>`,
      a.checked_in_at ? fmtDateTime(a.checked_in_at) : a.status === "confirmed" ? postButton(ctx, "/admin/events/checkin", "Check in", { className: "btn small", fields: { code: a.code, back: `/admin/events/${e.id}` } }) : ""]), { empty: "No bookings yet." })}
  ${canWrite && list.some((a) => a.status === "waitlisted") ? postButton(ctx, `/admin/events/${e.id}/promote`, "Fill open places from waitlist", { className: "btn small" }) : ""}
  <p class="hint">Contribution: ${e.price ? money(e.price) : "Included"} · Attendance rate ${list.filter((a) => a.status === "confirmed").length ? Math.round((attended / list.filter((a) => a.status === "confirmed").length) * 100) : 0}%</p></section>` : ""}`);
  });

  r.post("/admin/events/:id/cancel", requireCap("events.write"), (ctx) => attempt(ctx, `/admin/events/${ctx.params.id}`, () => {
    const e = getEvent(ctx.params.id);
    if (!e) throw new Error("Event not found.");
    cancelEvent(e, ctx.user!.id, "We're sorry — this experience has been canceled. Your booking has been released.");
    return "Event canceled and attendees notified.";
  }));

  r.post("/admin/events/:id/promote", requireCap("events.write"), (ctx) => attempt(ctx, `/admin/events/${ctx.params.id}`, () => { promoteWaitlist(getEvent(ctx.params.id)!); return "Waitlist processed."; }));

  r.post("/admin/events/:id", requireCap("events.write"), (ctx) => attempt(ctx, `/admin/events/${ctx.params.id}`, () => {
    const title = ctx.str("title", 150);
    const starts = fromLocalInput(ctx.str("starts_at")), ends = fromLocalInput(ctx.str("ends_at"));
    if (!title || !starts || !ends) throw new Error("Title, start and end are required.");
    if (ends <= starts) throw new Error("The event must end after it starts.");
    const slug = slugify(ctx.str("slug", 80) || title);
    const clash = one<{ id: string }>("SELECT id FROM events WHERE slug = ?", slug);
    if (clash && clash.id !== ctx.params.id) throw new Error("Another event uses that address.");
    const kind = ctx.str("kind") in KIND_LABEL ? ctx.str("kind") : "event";
    const fields = {
      title, slug, kind, summary: ctx.str("summary", 300), description: ctx.str("description", 10_000), host_name: ctx.str("host_name", 100),
      starts_at: starts, ends_at: ends, mode: ctx.str("mode") === "online" ? "online" : "in_person", city: ctx.str("city", 60), location: ctx.str("location", 200),
      online_url: /^https:\/\//.test(ctx.str("online_url", 300)) ? ctx.str("online_url", 300) : "", capacity: ctx.intOrNull("capacity"),
      guest_allowance: Math.max(0, ctx.int("guest_allowance")), price: parseMoney(ctx.str("price")), cancel_cutoff_hours: Math.max(0, ctx.int("cancel_cutoff_hours", 24)),
      symbol: ctx.str("symbol", 4) || "○", image_media_id: ctx.str("image_media_id", 60) || null, public_teaser: ctx.bool("public_teaser") ? 1 : 0, status: ctx.str("status") === "published" ? "published" : "draft", updated_at: clock.iso(),
    };
    let id = ctx.params.id;
    tx(() => {
      if (id === "new") { id = newId("evt"); insert("events", { id, ...fields, created_by: ctx.user!.id, created_at: clock.iso() }); }
      else update("events", id, fields);
      run("DELETE FROM event_plan_access WHERE event_id = ?", id);
      for (const p of ctx.arr("plans")) insert("event_plan_access", { event_id: id, plan_id: p });
      audit(ctx.user!.id, ctx.params.id === "new" ? "event.created" : "event.updated", { type: "event", id }, { after: fields });
    });
    const e = getEvent(id)!;
    if (e.capacity !== null) promoteWaitlist(e);
    ctx.setFlash(fields.status === "published" ? "Event saved and live." : "Saved as draft.");
    ctx.redirect(`/admin/events/${id}`);
  }));
}
