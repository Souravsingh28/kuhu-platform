import { all, insert, one, parseJson, run, tx, update } from "../../db/index.ts";
import { bus } from "../../lib/bus.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDate, slugify } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { circleMemberCount, circlePlanIds, roomMemberCount, roomPlanIds, type CircleRow, type RoomRow } from "../../domain/community.ts";
import { invalidateEntitlements } from "../../domain/entitlements.ts";
import { notify } from "../../domain/notify.ts";
import { listPlans } from "../../domain/plans.ts";
import { findUserByEmail } from "../../domain/users.ts";
import { mediaField } from "../../views/media.ts";
import { checkbox, csrf, field, pill, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { siteUrl } from "../../config.ts";
import { adminView, attempt } from "./kit.ts";

const SYMBOLS = ["○", "◇", "△", "☾", "✧", "✦", "❦"];
const commTabs = (active: string, pending: number) => tabs([
  { href: "/admin/community", label: "Rooms", active: active === "rooms" },
  { href: "/admin/community/circles", label: "Circles", active: active === "circles" },
  { href: "/admin/community/approvals", label: "Join approvals", active: active === "approvals", count: pending },
]);
const pendingCount = () => (one<{ n: number }>("SELECT (SELECT COUNT(*) FROM room_members WHERE status = 'pending') + (SELECT COUNT(*) FROM circle_members WHERE status = 'pending') AS n")?.n ?? 0);

const planChecks = (selected: string[]) => html`<div class="chip-checks">${listPlans().map((p) => html`<label class="chip-check"><input type="checkbox" name="plans" value="${p.id}" ${selected.includes(p.id) ? raw("checked") : ""}><span>${p.label}</span></label>`)}</div>`;

function setPlans(table: "room_plan_access" | "circle_plan_access", col: "room_id" | "circle_id", id: string, plans: string[]) {
  run(`DELETE FROM ${table} WHERE ${col} = ?`, id);
  for (const p of plans) insert(table, { [col]: id, plan_id: p });
}

export function registerAdminCommunity(r: Router) {
  r.get("/admin/community", requireCap("community.write"), (ctx) => {
    const rooms = all<RoomRow>("SELECT * FROM rooms ORDER BY archived, sort_order, name");
    const plans = Object.fromEntries(listPlans(true).map((p) => [p.id, p.label]));
    adminView(ctx, "community", "Community", html`${commTabs("rooms", pendingCount())}
${table(["Room", "Access", "Options", "Members", ""], rooms.map((rm) => [
      html`<strong>${rm.symbol} ${rm.name}</strong><span class="hint">/rooms/${rm.slug}</span>${rm.archived ? pill("archived") : ""}`,
      html`${rm.access_mode}${rm.lounge ? " · lounge" : ""}<span class="hint">${roomPlanIds(rm.id).map((id) => plans[id]).join(", ") || "All chat members"}</span>`,
      [rm.announcement_only ? "read-only" : "", rm.slow_mode_seconds ? `slow ${rm.slow_mode_seconds}s` : "", rm.join_approval ? "approval" : "", rm.capacity ? `cap ${rm.capacity}` : ""].filter(Boolean).join(" · ") || "—",
      roomMemberCount(rm.id), html`<a class="btn small" href="/admin/community/rooms/${rm.id}">Manage</a> <a class="btn small ghost" href="${siteUrl(`/rooms/${rm.slug}`)}" target="_blank" rel="noopener">Open</a>`,
    ]))}`, { sub: "Create rooms and circles without a deployment. Access is enforced on pages, the API and the realtime server.", actions: html`<a class="btn small primary" href="/admin/community/rooms/new">New room</a><a class="btn small" href="/admin/community/circles/new">New circle</a><a class="btn small ghost" href="${siteUrl("/feed")}" target="_blank" rel="noopener">Post announcement</a>` });
  });

  r.get("/admin/community/circles", requireCap("community.write"), (ctx) => {
    const circles = all<CircleRow>("SELECT * FROM circles ORDER BY status, name");
    adminView(ctx, "community", "Circles", html`${commTabs("circles", pendingCount())}
${table(["Circle", "Joining", "Members", "Status", ""], circles.map((c) => [html`<strong>${c.symbol} ${c.name}</strong><span class="hint">${c.topic}${c.city ? ` · ${c.city} chapter` : ""}</span>`, c.join_policy, circleMemberCount(c.id), statusPill(c.status), html`<a class="btn small" href="/admin/community/circles/${c.id}">Manage</a>`]))}`,
    { actions: html`<a class="btn small primary" href="/admin/community/circles/new">New circle</a>` });
  });

  r.get("/admin/community/approvals", requireCap("community.write"), (ctx) => {
    const roomReqs = all<{ room_id: string; user_id: string; name: string; display_name: string; email: string; created_at: string }>("SELECT m.room_id, m.user_id, r.name, p.display_name, u.email, m.created_at FROM room_members m JOIN rooms r ON r.id = m.room_id JOIN user_profiles p ON p.user_id = m.user_id JOIN users u ON u.id = m.user_id WHERE m.status = 'pending' ORDER BY m.created_at");
    const circleReqs = all<{ circle_id: string; user_id: string; name: string; display_name: string; email: string; created_at: string }>("SELECT m.circle_id, m.user_id, c.name, p.display_name, u.email, m.created_at FROM circle_members m JOIN circles c ON c.id = m.circle_id JOIN user_profiles p ON p.user_id = m.user_id JOIN users u ON u.id = m.user_id WHERE m.status = 'pending' ORDER BY m.created_at");
    const act = (kind: string, id: string, user: string) => html`${postButton(ctx, `/admin/community/approve`, "Approve", { className: "btn small primary", fields: { kind, id, user, decision: "approve" } })} ${postButton(ctx, `/admin/community/approve`, "Decline", { className: "btn small ghost", fields: { kind, id, user, decision: "decline" } })}`;
    adminView(ctx, "community", "Join approvals", html`${commTabs("approvals", roomReqs.length + circleReqs.length)}
<section class="panel"><h2>Rooms</h2>${table(["Member", "Room", "Requested", ""], roomReqs.map((x) => [html`<a href="/admin/members/${x.user_id}">${x.display_name}</a><span class="hint">${x.email}</span>`, x.name, fmtDate(x.created_at), act("room", x.room_id, x.user_id)]), { empty: "No pending room requests." })}</section>
<section class="panel"><h2>Circles</h2>${table(["Member", "Circle", "Requested", ""], circleReqs.map((x) => [html`<a href="/admin/members/${x.user_id}">${x.display_name}</a><span class="hint">${x.email}</span>`, x.name, fmtDate(x.created_at), act("circle", x.circle_id, x.user_id)]), { empty: "No pending circle requests." })}</section>`);
  });

  r.post("/admin/community/approve", requireCap("community.write"), (ctx) => attempt(ctx, "/admin/community/approvals", () => {
    const kind = ctx.str("kind"), id = ctx.str("id", 60), user = ctx.str("user", 60), approve = ctx.str("decision") === "approve";
    const tableName = kind === "room" ? "room_members" : "circle_members", col = kind === "room" ? "room_id" : "circle_id";
    if (approve) run(`UPDATE ${tableName} SET status = 'active' WHERE ${col} = ? AND user_id = ?`, id, user);
    else run(`DELETE FROM ${tableName} WHERE ${col} = ? AND user_id = ? AND status = 'pending'`, id, user);
    const name = one<{ name: string; slug: string }>(`SELECT name, slug FROM ${kind === "room" ? "rooms" : "circles"} WHERE id = ?`, id);
    notify(user, { type: "community", title: approve ? `You're in: ${name?.name}` : `Request not approved: ${name?.name}`, body: approve ? "Welcome — come on in." : "The hosts weren't able to add you this time.", link: approve ? `/${kind === "room" ? "rooms" : "circles"}/${name?.slug}` : "/home" });
    audit(ctx.user!.id, `${kind}.join_${approve ? "approved" : "declined"}`, { type: kind, id }, { meta: { user } });
    invalidateEntitlements(user);
    return approve ? "Approved." : "Declined.";
  }));

  // ---------------- rooms ----------------
  r.get("/admin/community/rooms/:id", requireCap("community.write"), (ctx) => {
    const rm = ctx.params.id === "new" ? null : one<RoomRow>("SELECT * FROM rooms WHERE id = ?", ctx.params.id);
    if (ctx.params.id !== "new" && !rm) throw new HttpError(404, "Room not found.");
    const members = rm ? all<{ user_id: string; role: string; status: string; display_name: string; email: string }>("SELECT m.user_id, m.role, m.status, p.display_name, u.email FROM room_members m JOIN user_profiles p ON p.user_id = m.user_id JOIN users u ON u.id = m.user_id WHERE m.room_id = ? ORDER BY m.role DESC, p.display_name", rm.id) : [];
    adminView(ctx, "community", rm ? `Room: ${rm.name}` : "New room", html`${commTabs("rooms", pendingCount())}
<form class="form-shell wide" method="post" action="/admin/community/rooms/${rm?.id ?? "new"}">${csrf(ctx)}
  <div class="form-grid">
    ${field({ label: "Name", name: "name", value: rm?.name, required: true })}${field({ label: "Address (slug)", name: "slug", value: rm?.slug })}
    ${field({ label: "Description", name: "description", value: rm?.description, full: true })}
    ${field({ label: "Symbol (cover)", name: "symbol", type: "select", value: rm?.symbol ?? "◇", options: SYMBOLS })}${field({ label: "Topics (comma separated)", name: "topics", value: rm ? parseJson<string[]>(rm.topics, []).join(", ") : "" })}
    ${mediaField({ name: "image_media_id", label: "Cover image", value: rm?.image_media_id, folder: "Community" })}
    ${field({ label: "Room rules", name: "rules", type: "textarea", rows: 3, value: rm?.rules ?? "Be kind, be curious, keep confidences.", full: true })}
    ${field({ label: "Access", name: "access_mode", type: "select", value: rm?.access_mode ?? "members", options: [["members", "Public to members (with chat)"], ["restricted", "Restricted to selected plans"], ["invite", "Invitation only"]] })}
    ${field({ label: "Slow mode (seconds between messages)", name: "slow_mode_seconds", type: "number", min: 0, value: rm?.slow_mode_seconds ?? 0 })}
    ${field({ label: "Member capacity (blank = unlimited)", name: "capacity", type: "number", min: 1, value: rm?.capacity ?? "" })}${field({ label: "Sort order", name: "sort_order", type: "number", value: rm?.sort_order ?? 10 })}
    <div class="field full"><span class="label">Plans with access (members / restricted modes; none = every chat member)</span>${planChecks(rm ? roomPlanIds(rm.id) : [])}</div>
  </div>
  <div class="checks">${checkbox("lounge", "Exclusive lounge (also requires the lounges entitlement)", Boolean(rm?.lounge))}${checkbox("announcement_only", "Announcements only — members read, hosts post", Boolean(rm?.announcement_only))}
    ${checkbox("join_approval", "Hosts approve join requests", Boolean(rm?.join_approval))}${checkbox("threads_enabled", "Threaded replies", rm ? Boolean(rm.threads_enabled) : true)}${checkbox("reactions_enabled", "Reactions", rm ? Boolean(rm.reactions_enabled) : true)}</div>
  <div class="form-actions">${rm ? html`<button class="btn ghost" type="submit" formaction="/admin/community/rooms/${rm.id}/archive">${rm.archived ? "Restore room" : "Archive room"}</button>` : ""}<button class="btn primary" type="submit">Save room</button></div>
</form>
${rm ? html`<section class="panel"><div class="panel-head"><h2>Members & hosts</h2></div>
  <form class="toolbar" method="post" action="/admin/community/rooms/${rm.id}/invite">${csrf(ctx)}<div class="search-box">${field({ label: "Invite or add by email", name: "email", type: "email", required: true })}</div>${field({ label: "Role", name: "role", type: "select", options: [["member", "Member"], ["moderator", "Host / moderator"]] })}<button class="btn small" type="submit">Add</button></form>
  ${table(["Member", "Role", "Status", ""], members.map((m) => [html`<a href="/admin/members/${m.user_id}">${m.display_name}</a><span class="hint">${m.email}</span>`, m.role, statusPill(m.status),
      html`${postButton(ctx, `/admin/community/rooms/${rm.id}/member`, m.role === "moderator" ? "Make member" : "Make host", { className: "btn small ghost", fields: { user: m.user_id, action: m.role === "moderator" ? "member" : "moderator" } })} ${postButton(ctx, `/admin/community/rooms/${rm.id}/member`, "Remove", { className: "btn small ghost", fields: { user: m.user_id, action: "remove" }, confirm: "Remove from this room?" })}`]), { empty: "No members yet." })}</section>` : ""}`);
  });

  r.post("/admin/community/rooms/:id", requireCap("community.write"), (ctx) => attempt(ctx, `/admin/community/rooms/${ctx.params.id}`, () => {
    const name = ctx.str("name", 80);
    if (!name) throw new Error("A room needs a name.");
    const slug = slugify(ctx.str("slug", 80) || name);
    const clash = one<{ id: string }>("SELECT id FROM rooms WHERE slug = ?", slug);
    if (clash && clash.id !== ctx.params.id) throw new Error("Another room uses that address.");
    const fields = {
      name, slug, description: ctx.str("description", 300), symbol: SYMBOLS.includes(ctx.str("symbol")) ? ctx.str("symbol") : "◇",
      topics: JSON.stringify(ctx.str("topics", 300).split(",").map((t) => t.trim()).filter(Boolean)), rules: ctx.str("rules", 2000),
      access_mode: ["members", "restricted", "invite"].includes(ctx.str("access_mode")) ? ctx.str("access_mode") : "members",
      image_media_id: ctx.str("image_media_id", 60) || null, lounge: ctx.bool("lounge") ? 1 : 0, announcement_only: ctx.bool("announcement_only") ? 1 : 0, join_approval: ctx.bool("join_approval") ? 1 : 0,
      threads_enabled: ctx.bool("threads_enabled") ? 1 : 0, reactions_enabled: ctx.bool("reactions_enabled") ? 1 : 0,
      slow_mode_seconds: Math.max(0, ctx.int("slow_mode_seconds")), capacity: ctx.intOrNull("capacity"), sort_order: ctx.int("sort_order", 10), updated_at: clock.iso(),
    };
    let id = ctx.params.id;
    tx(() => {
      if (id === "new") { id = newId("room"); insert("rooms", { id, ...fields, archived: 0, created_by: ctx.user!.id, created_at: clock.iso() }); }
      else update("rooms", id, fields);
      setPlans("room_plan_access", "room_id", id, ctx.arr("plans"));
      audit(ctx.user!.id, ctx.params.id === "new" ? "room.created" : "room.updated", { type: "room", id }, { after: { ...fields, plans: ctx.arr("plans") } });
    });
    invalidateEntitlements(null);
    bus.emitEvent("room:changed", id);
    ctx.setFlash("Room saved.");
    ctx.redirect(`/admin/community/rooms/${id}`);
  }));

  r.post("/admin/community/rooms/:id/archive", requireCap("community.write"), (ctx) => attempt(ctx, "/admin/community", () => {
    run("UPDATE rooms SET archived = 1 - archived, updated_at = ? WHERE id = ?", clock.iso(), ctx.params.id);
    audit(ctx.user!.id, "room.archive_toggled", { type: "room", id: ctx.params.id });
    invalidateEntitlements(null);
    return "Room updated.";
  }));

  r.post("/admin/community/rooms/:id/invite", requireCap("community.write"), (ctx) => attempt(ctx, `/admin/community/rooms/${ctx.params.id}`, () => {
    const u = findUserByEmail(ctx.str("email", 200));
    const room = one<RoomRow>("SELECT * FROM rooms WHERE id = ?", ctx.params.id);
    if (!u || !room) throw new Error("No account with that email.");
    const role = ctx.str("role") === "moderator" ? "moderator" : "member";
    run(`INSERT INTO room_members (room_id, user_id, role, status, created_at) VALUES (?, ?, ?, 'active', ?) ON CONFLICT(room_id, user_id) DO UPDATE SET role = excluded.role, status = 'active'`, room.id, u.id, role, clock.iso());
    notify(u.id, { type: "community", title: `You've been invited to ${room.name}`, link: `/rooms/${room.slug}` });
    audit(ctx.user!.id, "room.member_added", { type: "room", id: room.id }, { meta: { user: u.id, role } });
    invalidateEntitlements(u.id);
    return `${u.email} added.`;
  }));

  r.post("/admin/community/rooms/:id/member", requireCap("community.write"), (ctx) => attempt(ctx, `/admin/community/rooms/${ctx.params.id}`, () => {
    const user = ctx.str("user", 60), action = ctx.str("action");
    if (action === "remove") run("UPDATE room_members SET status = 'removed', role = 'member' WHERE room_id = ? AND user_id = ?", ctx.params.id, user);
    else run("UPDATE room_members SET role = ? WHERE room_id = ? AND user_id = ?", action === "moderator" ? "moderator" : "member", ctx.params.id, user);
    audit(ctx.user!.id, `room.member_${action}`, { type: "room", id: ctx.params.id }, { meta: { user } });
    invalidateEntitlements(user);
    return "Updated.";
  }));

  // ---------------- circles ----------------
  r.get("/admin/community/circles/:id", requireCap("community.write"), (ctx) => {
    const c = ctx.params.id === "new" ? null : one<CircleRow>("SELECT * FROM circles WHERE id = ?", ctx.params.id);
    if (ctx.params.id !== "new" && !c) throw new HttpError(404, "Circle not found.");
    const members = c ? all<{ user_id: string; role: string; status: string; display_name: string }>("SELECT m.user_id, m.role, m.status, p.display_name FROM circle_members m JOIN user_profiles p ON p.user_id = m.user_id WHERE m.circle_id = ? ORDER BY m.role DESC", c.id) : [];
    adminView(ctx, "community", c ? `Circle: ${c.name}` : "New circle", html`${commTabs("circles", pendingCount())}
<form class="form-shell wide" method="post" action="/admin/community/circles/${c?.id ?? "new"}">${csrf(ctx)}<div class="form-grid">
  ${field({ label: "Name", name: "name", value: c?.name, required: true })}${field({ label: "Address (slug)", name: "slug", value: c?.slug })}
  ${field({ label: "Description", name: "description", value: c?.description, full: true })}${field({ label: "Topic", name: "topic", value: c?.topic })}${field({ label: "City chapter (optional)", name: "city", value: c?.city })}
  ${field({ label: "Symbol", name: "symbol", type: "select", value: c?.symbol ?? "○", options: SYMBOLS })}${field({ label: "Joining", name: "join_policy", type: "select", value: c?.join_policy ?? "open", options: [["open", "Open to eligible members"], ["approval", "Host approval"], ["invite", "Invitation only"]] })}
  ${mediaField({ name: "image_media_id", label: "Cover image", value: c?.image_media_id, folder: "Community" })}
  ${field({ label: "House rules", name: "house_rules", type: "textarea", rows: 3, value: c?.house_rules ?? "Listen generously. Share what is yours to share.", full: true })}
  <div class="field full"><span class="label">Plans with access (none = all members with Circles)</span>${planChecks(c ? circlePlanIds(c.id) : [])}</div>
</div><div class="form-actions">${c ? html`<button class="btn ghost" type="submit" formaction="/admin/community/circles/${c.id}/archive">${c.status === "archived" ? "Restore" : "Archive"}</button>` : ""}<button class="btn primary" type="submit">Save circle</button></div></form>
${c ? html`<section class="panel"><h2>Members</h2><form class="toolbar" method="post" action="/admin/community/circles/${c.id}/invite">${csrf(ctx)}<div class="search-box">${field({ label: "Invite by email", name: "email", type: "email", required: true })}</div>${field({ label: "Role", name: "role", type: "select", options: [["member", "Member"], ["host", "Host"]] })}<button class="btn small" type="submit">Invite</button></form>
${table(["Member", "Role", "Status"], members.map((m) => [html`<a href="/admin/members/${m.user_id}">${m.display_name}</a>`, m.role, statusPill(m.status)]), { empty: "No members yet." })}</section>` : ""}`);
  });

  r.post("/admin/community/circles/:id", requireCap("community.write"), (ctx) => attempt(ctx, "/admin/community/circles", () => {
    const name = ctx.str("name", 80);
    if (!name) throw new Error("A circle needs a name.");
    const slug = slugify(ctx.str("slug", 80) || name);
    const clash = one<{ id: string }>("SELECT id FROM circles WHERE slug = ?", slug);
    if (clash && clash.id !== ctx.params.id) throw new Error("Another circle uses that address.");
    const fields = { name, slug, description: ctx.str("description", 300), topic: ctx.str("topic", 60), city: ctx.str("city", 60), symbol: SYMBOLS.includes(ctx.str("symbol")) ? ctx.str("symbol") : "○", join_policy: ["open", "approval", "invite"].includes(ctx.str("join_policy")) ? ctx.str("join_policy") : "open", house_rules: ctx.str("house_rules", 2000), image_media_id: ctx.str("image_media_id", 60) || null, updated_at: clock.iso() };
    let id = ctx.params.id;
    tx(() => {
      if (id === "new") { id = newId("cir"); insert("circles", { id, ...fields, status: "active", created_by: ctx.user!.id, created_at: clock.iso() }); }
      else update("circles", id, fields);
      setPlans("circle_plan_access", "circle_id", id, ctx.arr("plans"));
      audit(ctx.user!.id, ctx.params.id === "new" ? "circle.created" : "circle.updated", { type: "circle", id });
    });
    ctx.setFlash("Circle saved.");
    ctx.redirect(`/admin/community/circles/${id}`);
  }));

  r.post("/admin/community/circles/:id/archive", requireCap("community.write"), (ctx) => attempt(ctx, "/admin/community/circles", () => {
    run("UPDATE circles SET status = CASE status WHEN 'active' THEN 'archived' ELSE 'active' END, updated_at = ? WHERE id = ?", clock.iso(), ctx.params.id);
    audit(ctx.user!.id, "circle.archive_toggled", { type: "circle", id: ctx.params.id });
    return "Circle updated.";
  }));

  r.post("/admin/community/circles/:id/invite", requireCap("community.write"), (ctx) => attempt(ctx, `/admin/community/circles/${ctx.params.id}`, () => {
    const u = findUserByEmail(ctx.str("email", 200));
    const c = one<CircleRow>("SELECT * FROM circles WHERE id = ?", ctx.params.id);
    if (!u || !c) throw new Error("No account with that email.");
    const role = ctx.str("role") === "host" ? "host" : "member";
    run(`INSERT INTO circle_members (circle_id, user_id, role, status, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(circle_id, user_id) DO UPDATE SET role = excluded.role, status = excluded.status`, c.id, u.id, role, role === "host" ? "active" : "invited", clock.iso());
    notify(u.id, { type: "community", title: `You're invited to ${c.name}`, link: `/circles/${c.slug}` });
    audit(ctx.user!.id, "circle.invited", { type: "circle", id: c.id }, { meta: { user: u.id, role } });
    return `${u.email} invited.`;
  }));

  void ((_: Context) => _);
}
