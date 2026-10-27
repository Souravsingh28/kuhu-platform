import { all, insert, one, parseJson, run, update } from "../db/index.ts";
import { bus } from "../lib/bus.ts";
import { addMs, clock } from "../lib/clock.ts";
import { hit } from "../lib/ratelimit.ts";
import { newId } from "../lib/security.ts";
import { hasFeature, type Entitlements } from "./entitlements.ts";
import { createReport, evaluateText, postingBlock, recordFilterHit } from "./moderation.ts";
import { notify } from "./notify.ts";
import { getSetting } from "./settings.ts";
import { mediaUrlById } from "./media.ts";

export interface Viewer { id: string; caps: Set<string> }

export interface RoomRow {
  id: string; slug: string; name: string; description: string; topics: string; rules: string; symbol: string;
  access_mode: "members" | "restricted" | "invite"; lounge: number; announcement_only: number; threads_enabled: number;
  reactions_enabled: number; slow_mode_seconds: number; capacity: number | null; join_approval: number; archived: number;
  sort_order: number; image_media_id: string | null; created_by: string | null; created_at: string; updated_at: string;
}
export interface CircleRow {
  id: string; slug: string; name: string; description: string; topic: string; symbol: string; join_policy: "open" | "approval" | "invite";
  city: string; house_rules: string; status: string; image_media_id: string | null; created_at: string; updated_at: string;
}

export const REACTIONS = ["♡", "✧", "☾", "👏", "🙏", "😊"];
export const getRoom = (id: string) => one<RoomRow>("SELECT * FROM rooms WHERE id = ?", id);
export const getRoomBySlug = (slug: string) => one<RoomRow>("SELECT * FROM rooms WHERE slug = ?", slug);
export const roomPlanIds = (roomId: string) => all<{ plan_id: string }>("SELECT plan_id FROM room_plan_access WHERE room_id = ?", roomId).map((r) => r.plan_id);
export const roomMembership = (roomId: string, userId: string) =>
  one<{ role: string; status: string; last_read_at: string | null }>("SELECT role, status, last_read_at FROM room_members WHERE room_id = ? AND user_id = ?", roomId, userId);
export const roomMemberCount = (roomId: string) => one<{ n: number }>("SELECT COUNT(*) AS n FROM room_members WHERE room_id = ? AND status = 'active'", roomId)?.n ?? 0;

export interface RoomAccess { canRead: boolean; canPost: boolean; canJoin: boolean; isModerator: boolean; reason: string; membershipStatus: string | null }

/** The single policy used by pages, the JSON API and the websocket server. Default deny. */
export function roomAccess(viewer: Viewer | null, ent: Entitlements, room: RoomRow): RoomAccess {
  const deny = (reason: string, canJoin = false, membershipStatus: string | null = null): RoomAccess => ({ canRead: false, canPost: false, canJoin, isModerator: false, reason, membershipStatus });
  if (!viewer) return deny("Sign in to enter KUHU rooms.");
  const staffMod = viewer.caps.has("chats.moderate");
  if (staffMod) return { canRead: true, canPost: !room.archived, canJoin: false, isModerator: true, reason: "", membershipStatus: "staff" };
  if (room.archived) return deny("This room has been archived.");
  if (ent.suspended) return deny("Your community access is suspended.");
  if (!hasFeature(ent, "chat")) return deny("Member chat is not included in your membership.");
  if (room.lounge && !hasFeature(ent, "lounges")) return deny("Exclusive lounges are reserved for higher tiers.");
  const plans = roomPlanIds(room.id);
  if (plans.length && !plans.some((p) => ent.planIds.includes(p))) return deny("This room is reserved for other membership tiers.");
  if (room.access_mode === "restricted" && !plans.length) return deny("This room is restricted.");
  const m = roomMembership(room.id, viewer.id);
  const isRoomMod = m?.role === "moderator" && m.status === "active";
  if (room.access_mode === "invite" && m?.status !== "active" && m?.status !== "invited") return deny("This room is by invitation only.");
  if (m?.status === "removed") return deny("You have been removed from this room.");
  if (m?.status !== "active") {
    if (m?.status === "pending") return deny("Your request to join is awaiting approval.", false, "pending");
    if (room.capacity && roomMemberCount(room.id) >= room.capacity) return deny("This room is at capacity.");
    return { ...deny(room.join_approval ? "Request to join this room." : "Join this room to read and post.", true, m?.status ?? null) };
  }
  return { canRead: true, canPost: !room.announcement_only || isRoomMod, canJoin: false, isModerator: isRoomMod, reason: "", membershipStatus: "active" };
}

export function listRoomsForViewer(viewer: Viewer, ent: Entitlements, opts: { lounge?: boolean } = {}) {
  const rooms = all<RoomRow>(`SELECT * FROM rooms WHERE archived = 0 ${opts.lounge === undefined ? "" : `AND lounge = ${opts.lounge ? 1 : 0}`} ORDER BY sort_order, name`);
  const unread = unreadCounts(viewer.id);
  return rooms.map((room) => ({ room, access: roomAccess(viewer, ent, room), unread: unread.get(room.id) ?? 0, members: roomMemberCount(room.id) }))
    .filter((r) => r.access.canRead || r.access.canJoin || r.access.membershipStatus === "pending" || (!r.room.lounge && r.room.access_mode !== "invite"));
}

export function joinRoom(viewer: Viewer, ent: Entitlements, room: RoomRow): "active" | "pending" {
  const a = roomAccess(viewer, ent, room);
  if (a.canRead) return "active";
  if (!a.canJoin) throw new Error(a.reason);
  const status = room.join_approval ? "pending" : "active";
  run(`INSERT INTO room_members (room_id, user_id, role, status, last_read_at, created_at) VALUES (?, ?, 'member', ?, ?, ?)
       ON CONFLICT(room_id, user_id) DO UPDATE SET status = excluded.status`, room.id, viewer.id, status, clock.iso(), clock.iso());
  return status;
}

export function leaveRoom(userId: string, roomId: string) {
  run("DELETE FROM room_members WHERE room_id = ? AND user_id = ? AND role != 'moderator'", roomId, userId);
}

// ---------------- messages ----------------
export interface MessageView {
  id: string; roomId: string; parentId: string | null; body: string; status: string; pinned: boolean; isAnnouncement: boolean;
  createdAt: string; editedAt: string | null; author: { id: string; name: string; avatar: string; verified: boolean; photo: string | null };
  reactions: { emoji: string; count: number; mine: boolean }[]; replyCount: number; mine: boolean;
}

type MessageJoined = { id: string; room_id: string; user_id: string; parent_id: string | null; body: string; status: string; pinned: number; is_announcement: number; created_at: string; edited_at: string | null; display_name: string; avatar: string; verified_badge: number; photo_media_id: string | null };

const MSG_SELECT = `SELECT m.id, m.room_id, m.user_id, m.parent_id, m.body, m.status, m.pinned, m.is_announcement, m.created_at, m.edited_at,
  p.display_name, p.avatar, p.verified_badge, p.photo_media_id FROM messages m JOIN user_profiles p ON p.user_id = m.user_id`;

export function toMessageView(m: MessageJoined, viewerId: string | null): MessageView {
  const reactions = all<{ emoji: string; count: number; mine: number }>(
    "SELECT emoji, COUNT(*) AS count, MAX(user_id = ?) AS mine FROM reactions WHERE message_id = ? GROUP BY emoji ORDER BY MIN(created_at)", viewerId ?? "", m.id,
  ).map((r) => ({ emoji: r.emoji, count: r.count, mine: Boolean(r.mine) }));
  const replyCount = one<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE parent_id = ? AND status IN ('visible','masked')", m.id)?.n ?? 0;
  return {
    id: m.id, roomId: m.room_id, parentId: m.parent_id, body: m.status === "removed" ? "Message removed by moderation." : m.body, status: m.status,
    pinned: Boolean(m.pinned), isAnnouncement: Boolean(m.is_announcement), createdAt: m.created_at, editedAt: m.edited_at,
    author: { id: m.user_id, name: m.display_name, avatar: m.avatar, verified: Boolean(m.verified_badge), photo: mediaUrlById(m.photo_media_id) },
    reactions, replyCount, mine: m.user_id === viewerId,
  };
}

export function getMessageView(id: string, viewerId: string | null) {
  const m = one<MessageJoined>(`${MSG_SELECT} WHERE m.id = ?`, id);
  return m ? toMessageView(m, viewerId) : null;
}

export function listMessages(viewer: Viewer, room: RoomRow, opts: { before?: string; limit?: number; q?: string; parentId?: string } = {}) {
  const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
  const staff = viewer.caps.has("chats.moderate");
  const where = ["m.room_id = ?"];
  const params: (string | number)[] = [room.id];
  where.push(staff ? "1 = 1" : "(m.status IN ('visible','masked','removed') OR (m.status = 'pending_review' AND m.user_id = ?))");
  if (!staff) params.push(viewer.id);
  if (opts.parentId) { where.push("m.parent_id = ?"); params.push(opts.parentId); }
  else if (!opts.q) where.push("m.parent_id IS NULL");
  if (opts.before) { where.push("m.created_at < ?"); params.push(opts.before); }
  if (opts.q) { where.push("m.body LIKE ? ESCAPE '\\' AND m.status IN ('visible','masked')"); params.push(`%${opts.q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`); }
  const blocked = all<{ blocked_id: string }>("SELECT blocked_id FROM user_blocks WHERE blocker_id = ?", viewer.id).map((b) => b.blocked_id);
  const rows = all<MessageJoined>(`${MSG_SELECT} WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC LIMIT ${limit}`, ...params)
    .filter((m) => !blocked.includes(m.user_id));
  return rows.reverse().map((m) => toMessageView(m, viewer.id));
}

export function pinnedMessages(room: RoomRow, viewerId: string) {
  return all<MessageJoined>(`${MSG_SELECT} WHERE m.room_id = ? AND m.pinned = 1 AND m.status IN ('visible','masked') ORDER BY m.created_at DESC LIMIT 5`, room.id)
    .map((m) => toMessageView(m, viewerId));
}

export interface SendResult { ok: boolean; message?: MessageView; error?: string; code?: string; warning?: string; held?: boolean; moderationEventId?: string }

export function sendMessage(viewer: Viewer, ent: Entitlements, room: RoomRow, body: string, opts: { parentId?: string | null; announcement?: boolean } = {}): SendResult {
  const access = roomAccess(viewer, ent, room);
  if (!access.canRead) return { ok: false, code: "forbidden", error: access.reason };
  if (!access.canPost) return { ok: false, code: "read_only", error: "Only hosts can post in this room." };
  const block = postingBlock(viewer.id, room.id);
  if (block.blocked) return { ok: false, code: "sanctioned", error: block.until ? `You are ${block.reason} until ${new Date(block.until).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}.` : `You are ${block.reason}.` };
  const text = body.replace(/\r\n?/g, "\n").trim();
  if (!text) return { ok: false, code: "empty", error: "Write something first." };
  if (text.length > 2000) return { ok: false, code: "too_long", error: "Messages are limited to 2,000 characters." };
  if (!access.isModerator && !hit(`msg:${viewer.id}`, getSetting("message_rate_per_10s"), 10_000).ok) return { ok: false, code: "rate_limited", error: "You're sending messages too quickly. Take a breath." };
  if (room.slow_mode_seconds && !access.isModerator) {
    const last = one<{ created_at: string }>("SELECT created_at FROM messages WHERE room_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1", room.id, viewer.id);
    if (last && Date.parse(last.created_at) > clock.ms() - room.slow_mode_seconds * 1000) return { ok: false, code: "slow_mode", error: `Slow mode is on: one message every ${room.slow_mode_seconds} seconds.` };
  }
  let parentId: string | null = null;
  if (opts.parentId) {
    if (!room.threads_enabled) return { ok: false, code: "no_threads", error: "Threads are turned off in this room." };
    const parent = one<{ room_id: string; parent_id: string | null }>("SELECT room_id, parent_id FROM messages WHERE id = ?", opts.parentId);
    if (!parent || parent.room_id !== room.id) return { ok: false, code: "bad_parent", error: "That conversation could not be found." };
    parentId = parent.parent_id ?? opts.parentId;
  }

  const ev = evaluateText(text);
  const id = newId("msg");
  if (ev.action === "block" || ev.action === "mute") {
    const r = recordFilterHit(viewer.id, `room:${room.id}`, ev, text);
    return { ok: false, code: "filtered", moderationEventId: r.eventId, error: r.muted ? "This message breaks community rules and was not sent. You have been temporarily muted; you can appeal from Appeals." : "This message breaks community rules and was not sent. If you think this is a mistake, you can appeal." };
  }
  const status = ev.action === "review" ? "pending_review" : ev.action === "mask" ? "masked" : "visible";
  insert("messages", {
    id, room_id: room.id, user_id: viewer.id, parent_id: parentId, body: status === "masked" ? ev.masked : text, status,
    pinned: 0, is_announcement: opts.announcement && access.isModerator ? 1 : 0,
    moderation: ev.matches.length ? JSON.stringify({ action: ev.action, rules: ev.matches.map((m) => m.label), original: status === "masked" ? text : undefined }) : null,
    created_at: clock.iso(),
  });
  run("UPDATE room_members SET last_read_at = ? WHERE room_id = ? AND user_id = ?", clock.iso(), room.id, viewer.id);
  let moderationEventId: string | undefined;
  if (ev.matches.length) moderationEventId = recordFilterHit(viewer.id, `message:${id}`, ev, text).eventId;
  if (status === "pending_review") createReport({ reporterId: null, targetType: "message", targetId: id, reason: "Held by keyword filter", details: ev.matches.map((m) => m.label).join(", "), source: "filter" });

  const view = getMessageView(id, viewer.id)!;
  if (status !== "pending_review") {
    bus.emitEvent("room:message", room.id, view as unknown as Record<string, unknown>);
    notifyMentions(viewer, room, view);
  }
  return {
    ok: true, message: view, held: status === "pending_review", moderationEventId,
    warning: ev.action === "warn" ? "Sent — but please keep KUHU's community rules in mind." : status === "masked" ? "Sent with some words hidden by community rules." : status === "pending_review" ? "Your message is waiting for a moderator before others can see it." : undefined,
  };
}

function notifyMentions(viewer: Viewer, room: RoomRow, msg: MessageView) {
  const names = [...msg.body.matchAll(/@([\p{L}\p{N}_.-]{2,40})/gu)].map((m) => m[1].toLowerCase());
  if (!names.length) return;
  const members = all<{ user_id: string; display_name: string }>(
    "SELECT rm.user_id, p.display_name FROM room_members rm JOIN user_profiles p ON p.user_id = rm.user_id WHERE rm.room_id = ? AND rm.status = 'active'", room.id,
  );
  for (const m of members) {
    const handle = m.display_name.toLowerCase().replace(/\s+/g, "");
    if (m.user_id !== viewer.id && (names.includes(handle) || names.includes(m.display_name.toLowerCase().split(" ")[0]))) {
      notify(m.user_id, { type: "mention", title: `${msg.author.name} mentioned you in ${room.name}`, body: msg.body.slice(0, 140), link: `/rooms/${room.slug}` });
    }
  }
}

export function toggleReaction(viewer: Viewer, ent: Entitlements, messageId: string, emoji: string): MessageView | null {
  if (!REACTIONS.includes(emoji)) throw new Error("Unsupported reaction.");
  const m = one<{ room_id: string; status: string }>("SELECT room_id, status FROM messages WHERE id = ?", messageId);
  if (!m || !["visible", "masked"].includes(m.status)) return null;
  const room = getRoom(m.room_id)!;
  if (!room.reactions_enabled || !roomAccess(viewer, ent, room).canRead) throw new Error("You can't react here.");
  if (postingBlock(viewer.id, room.id).blocked) throw new Error("You are muted.");
  const exists = one("SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?", messageId, viewer.id, emoji);
  if (exists) run("DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?", messageId, viewer.id, emoji);
  else insert("reactions", { message_id: messageId, user_id: viewer.id, emoji, created_at: clock.iso() });
  const view = getMessageView(messageId, null)!;
  bus.emitEvent("room:message-updated", room.id, view as unknown as Record<string, unknown>);
  return getMessageView(messageId, viewer.id);
}

export function setPinned(messageId: string, pinned: boolean) {
  const m = one<{ room_id: string }>("SELECT room_id FROM messages WHERE id = ?", messageId);
  if (!m) return;
  run("UPDATE messages SET pinned = ? WHERE id = ?", pinned ? 1 : 0, messageId);
  bus.emitEvent("room:message-updated", m.room_id, getMessageView(messageId, null) as unknown as Record<string, unknown>);
}

export function deleteOwnMessage(viewerId: string, messageId: string) {
  const m = one<{ room_id: string; user_id: string }>("SELECT room_id, user_id FROM messages WHERE id = ?", messageId);
  if (!m || m.user_id !== viewerId) throw new Error("You can only delete your own messages.");
  run("UPDATE messages SET status = 'removed', body = '' WHERE id = ?", messageId);
  bus.emitEvent("room:message-updated", m.room_id, getMessageView(messageId, null) as unknown as Record<string, unknown>);
}

export function unreadCounts(userId: string): Map<string, number> {
  const rows = all<{ room_id: string; n: number }>(
    `SELECT rm.room_id, COUNT(m.id) AS n FROM room_members rm
       JOIN messages m ON m.room_id = rm.room_id AND m.created_at > COALESCE(rm.last_read_at, '') AND m.user_id != rm.user_id AND m.status IN ('visible','masked')
      WHERE rm.user_id = ? AND rm.status = 'active' GROUP BY rm.room_id`, userId,
  );
  return new Map(rows.map((r) => [r.room_id, r.n]));
}

export function markRoomRead(userId: string, roomId: string) {
  run("UPDATE room_members SET last_read_at = ? WHERE room_id = ? AND user_id = ?", clock.iso(), roomId, userId);
}

// ---------------- circles & feed ----------------
export const getCircleBySlug = (slug: string) => one<CircleRow>("SELECT * FROM circles WHERE slug = ?", slug);
export const circlePlanIds = (id: string) => all<{ plan_id: string }>("SELECT plan_id FROM circle_plan_access WHERE circle_id = ?", id).map((r) => r.plan_id);
export const circleMembership = (circleId: string, userId: string) => one<{ role: string; status: string }>("SELECT role, status FROM circle_members WHERE circle_id = ? AND user_id = ?", circleId, userId);
export const circleMemberCount = (id: string) => one<{ n: number }>("SELECT COUNT(*) AS n FROM circle_members WHERE circle_id = ? AND status = 'active'", id)?.n ?? 0;

export function circleAccess(viewer: Viewer | null, ent: Entitlements, c: CircleRow) {
  if (!viewer) return { canView: false, isMember: false, canJoin: false, reason: "Sign in to view circles." };
  if (viewer.caps.has("community.write")) return { canView: true, isMember: true, canJoin: false, reason: "" };
  if (!hasFeature(ent, "circles")) return { canView: false, isMember: false, canJoin: false, reason: "KUHU Circles are not included in your membership." };
  const plans = circlePlanIds(c.id);
  if (plans.length && !plans.some((p) => ent.planIds.includes(p))) return { canView: false, isMember: false, canJoin: false, reason: "This circle is reserved for other tiers." };
  const m = circleMembership(c.id, viewer.id);
  if (m?.status === "active") return { canView: true, isMember: true, canJoin: false, reason: "" };
  if (m?.status === "pending") return { canView: true, isMember: false, canJoin: false, reason: "Your request is awaiting the host." };
  if (c.join_policy === "invite" && m?.status !== "invited") return { canView: true, isMember: false, canJoin: false, reason: "This circle is by invitation." };
  return { canView: true, isMember: false, canJoin: true, reason: "" };
}

export function joinCircle(viewer: Viewer, ent: Entitlements, c: CircleRow): "active" | "pending" {
  const a = circleAccess(viewer, ent, c);
  if (a.isMember) return "active";
  if (!a.canJoin) throw new Error(a.reason);
  const status = c.join_policy === "approval" && circleMembership(c.id, viewer.id)?.status !== "invited" ? "pending" : "active";
  run(`INSERT INTO circle_members (circle_id, user_id, role, status, created_at) VALUES (?, ?, 'member', ?, ?)
       ON CONFLICT(circle_id, user_id) DO UPDATE SET status = excluded.status`, c.id, viewer.id, status, clock.iso());
  return status;
}

export interface PostView { id: string; body: string; status: string; kind: string; pinned: boolean; createdAt: string; author: { id: string; name: string; avatar: string; verified: boolean; photo: string | null }; replies: PostView[]; mine: boolean; moderation: string[] }

export function listPosts(viewer: Viewer, circleId: string | null, limit = 30): PostView[] {
  const staff = viewer.caps.has("moderation.review");
  const rows = all<{ id: string; body: string; status: string; kind: string; pinned: number; created_at: string; author_id: string; display_name: string; avatar: string; verified_badge: number; photo_media_id: string | null; moderation: string | null }>(
    `SELECT po.*, p.display_name, p.avatar, p.verified_badge, p.photo_media_id FROM posts po JOIN user_profiles p ON p.user_id = po.author_id
      WHERE ${circleId ? "po.circle_id = ?" : "po.circle_id IS NULL"} AND po.parent_id IS NULL
        AND (po.status IN ('visible','masked') OR (po.status = 'pending_review' AND (po.author_id = ? OR ?)))
      ORDER BY po.pinned DESC, po.created_at DESC LIMIT ${limit}`,
    ...(circleId ? [circleId] : []), viewer.id, staff ? 1 : 0,
  );
  const blocked = new Set(all<{ blocked_id: string }>("SELECT blocked_id FROM user_blocks WHERE blocker_id = ?", viewer.id).map((b) => b.blocked_id));
  const toView = (r: (typeof rows)[number]): PostView => ({
    id: r.id, body: r.body, status: r.status, kind: r.kind, pinned: Boolean(r.pinned), createdAt: r.created_at,
    author: { id: r.author_id, name: r.display_name, avatar: r.avatar, verified: Boolean(r.verified_badge), photo: mediaUrlById(r.photo_media_id) }, mine: r.author_id === viewer.id,
    moderation: parseJson<{ rules?: string[] }>(r.moderation, {}).rules ?? [], replies: [],
  });
  return rows.filter((r) => !blocked.has(r.author_id)).map((r) => {
    const v = toView(r);
    v.replies = all<(typeof rows)[number]>(
      `SELECT po.*, p.display_name, p.avatar, p.verified_badge, p.photo_media_id FROM posts po JOIN user_profiles p ON p.user_id = po.author_id
        WHERE po.parent_id = ? AND (po.status IN ('visible','masked') OR (po.status = 'pending_review' AND po.author_id = ?)) ORDER BY po.created_at`, r.id, viewer.id,
    ).filter((x) => !blocked.has(x.author_id)).map(toView);
    return v;
  });
}

export function createPost(viewer: Viewer, input: { circleId: string | null; parentId?: string | null; body: string; kind?: "post" | "announcement" }): SendResult & { postId?: string } {
  const block = postingBlock(viewer.id);
  if (block.blocked) return { ok: false, code: "sanctioned", error: `You are ${block.reason}${block.until ? ` until ${new Date(block.until).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}` : ""}.` };
  const text = input.body.trim();
  if (!text) return { ok: false, error: "Write something first." };
  if (text.length > 5000) return { ok: false, error: "Posts are limited to 5,000 characters." };
  if (!hit(`post:${viewer.id}`, 5, 60_000).ok) return { ok: false, error: "You're posting too quickly. Please wait a minute." };
  if (input.parentId && !one("SELECT 1 FROM posts WHERE id = ? AND parent_id IS NULL", input.parentId)) return { ok: false, error: "That post could not be found." };
  const ev = evaluateText(text);
  if (ev.action === "block" || ev.action === "mute") {
    const r = recordFilterHit(viewer.id, "post:new", ev, text);
    return { ok: false, code: "filtered", moderationEventId: r.eventId, error: "This post breaks community rules and was not published. You can appeal if you think this is a mistake." };
  }
  const id = newId("pst");
  const status = ev.action === "review" ? "pending_review" : ev.action === "mask" ? "masked" : "visible";
  insert("posts", {
    id, circle_id: input.circleId, author_id: viewer.id, parent_id: input.parentId ?? null, kind: input.kind ?? "post",
    body: status === "masked" ? ev.masked : text, status, pinned: 0,
    moderation: ev.matches.length ? JSON.stringify({ action: ev.action, rules: ev.matches.map((m) => m.label), original: status === "masked" ? text : undefined }) : null,
    created_at: clock.iso(), updated_at: clock.iso(),
  });
  let moderationEventId: string | undefined;
  if (ev.matches.length) moderationEventId = recordFilterHit(viewer.id, `post:${id}`, ev, text).eventId;
  if (status === "pending_review") createReport({ reporterId: null, targetType: "post", targetId: id, reason: "Held by keyword filter", details: ev.matches.map((m) => m.label).join(", "), source: "filter" });
  return { ok: true, postId: id, held: status === "pending_review", moderationEventId, warning: ev.action === "warn" ? "Posted — please keep the house rules in mind." : status === "pending_review" ? "Your post is waiting for a moderator." : undefined };
}

export function deleteOwnPost(viewerId: string, postId: string) {
  const p = one<{ author_id: string }>("SELECT author_id FROM posts WHERE id = ?", postId);
  if (!p || p.author_id !== viewerId) throw new Error("You can only delete your own posts.");
  update("posts", postId, { status: "removed", updated_at: clock.iso() });
}

export function blockUser(blockerId: string, blockedId: string) {
  if (blockerId === blockedId) return;
  run("INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)", blockerId, blockedId, clock.iso());
}

/** Members recently active in a room (used for presence fallback when the socket is offline). */
export const recentlyActive = (roomId: string) =>
  all<{ user_id: string }>("SELECT DISTINCT user_id FROM messages WHERE room_id = ? AND created_at > ?", roomId, addMs(clock.iso(), -15 * 60_000)).map((r) => r.user_id);
