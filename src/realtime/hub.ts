import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { runtime } from "../config.ts";
import { one } from "../db/index.ts";
import { bus } from "../lib/bus.ts";
import { parseCookies } from "../lib/http.ts";
import { hit } from "../lib/ratelimit.ts";
import { acceptUpgrade, rejectUpgrade, type WsConnection } from "../lib/ws.ts";
import { audit } from "../domain/audit.ts";
import {
  deleteOwnMessage, getMessageView, getRoom, getRoomBySlug, listMessages, markRoomRead, pinnedMessages, roomAccess,
  sendMessage, setPinned, toggleReaction, type RoomRow, type Viewer,
} from "../domain/community.ts";
import { getEntitlements } from "../domain/entitlements.ts";
import { setContentStatus } from "../domain/moderation.ts";
import { staffAccess } from "../domain/permissions.ts";
import { getProfile, loadSession } from "../domain/users.ts";

/**
 * Authenticated realtime hub. Every inbound action re-validates the session, entitlements,
 * room policy and sanctions from the database — a socket never carries trusted state, so
 * opening another socket or device cannot bypass a ban, mute or plan change.
 */
interface Client { ws: WsConnection; token: string; userId: string; name: string; avatar: string; typing: boolean; rooms: Set<string> }
const clients = new Set<Client>();

const viewerOf = (c: Client): Viewer => ({ id: c.userId, caps: staffAccess(c.userId).caps });
const send = (c: Client, data: Record<string, unknown>) => c.ws.send(data);

function online(roomId: string) {
  const seen = new Map<string, { id: string; name: string; avatar: string }>();
  for (const c of clients) if (c.rooms.has(roomId)) seen.set(c.userId, { id: c.userId, name: c.name, avatar: c.avatar });
  return [...seen.values()];
}

function broadcastPresence(roomId: string) {
  const list = online(roomId);
  for (const c of clients) if (c.rooms.has(roomId)) send(c, { t: "presence", roomId, online: list });
}

function blocked(blocker: string, author: string) {
  return Boolean(one("SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?", blocker, author));
}

/** Re-checks room access for each subscriber before delivery. */
function deliver(roomId: string, type: "message" | "update", msg: Record<string, unknown>) {
  const room = getRoom(roomId);
  if (!room) return;
  const author = (msg.author as { id: string } | undefined)?.id ?? "";
  for (const c of clients) {
    if (!c.rooms.has(roomId)) continue;
    const viewer = viewerOf(c);
    if (!roomAccess(viewer, getEntitlements(c.userId), room).canRead) { c.rooms.delete(roomId); send(c, { t: "revoked", roomId, reason: "You no longer have access to this room." }); continue; }
    if (msg.status === "pending_review" && author !== c.userId && !viewer.caps.has("chats.moderate")) continue;
    if (author && blocked(c.userId, author)) continue;
    const view = msg.id ? getMessageView(String(msg.id), c.userId) : null;
    send(c, { t: type, roomId, message: view ?? msg });
  }
}

function sessionValid(c: Client) {
  const s = loadSession(c.token);
  if (!s || s.user.id !== c.userId) { c.ws.close(4001, "Session ended"); return false; }
  return true;
}

function resolveRoom(c: Client, slug: unknown): { room: RoomRow; viewer: Viewer } | null {
  const room = typeof slug === "string" ? getRoomBySlug(slug) : undefined;
  if (!room) { send(c, { t: "error", code: "not_found", error: "Room not found." }); return null; }
  return { room, viewer: viewerOf(c) };
}

function handle(c: Client, raw: string) {
  let m: Record<string, any>;
  try { m = JSON.parse(raw); } catch { return; }
  if (!m || typeof m.t !== "string") return;
  if (m.t === "ping") return send(c, { t: "pong" });
  if (!hit(`ws:${c.userId}`, 60, 10_000).ok) return send(c, { t: "error", code: "rate_limited", error: "Slow down a little." });
  if (!sessionValid(c)) return;
  const ent = getEntitlements(c.userId);

  switch (m.t) {
    case "join": {
      const r = resolveRoom(c, m.room); if (!r) return;
      const access = roomAccess(r.viewer, ent, r.room);
      if (!access.canRead) return send(c, { t: "error", code: "forbidden", roomId: r.room.id, error: access.reason });
      c.rooms.add(r.room.id);
      markRoomRead(c.userId, r.room.id);
      send(c, { t: "joined", roomId: r.room.id, slug: r.room.slug, canPost: access.canPost, isModerator: access.isModerator, messages: listMessages(r.viewer, r.room), pinned: pinnedMessages(r.room, c.userId) });
      return broadcastPresence(r.room.id);
    }
    case "leave": {
      const r = resolveRoom(c, m.room); if (!r) return;
      c.rooms.delete(r.room.id);
      return broadcastPresence(r.room.id);
    }
    case "send": {
      const r = resolveRoom(c, m.room); if (!r) return;
      const res = sendMessage(r.viewer, ent, r.room, String(m.body ?? ""), { parentId: m.parentId ? String(m.parentId) : null, announcement: Boolean(m.announcement) });
      return send(c, { t: "ack", clientId: m.clientId ?? null, ok: res.ok, error: res.error, code: res.code, warning: res.warning, held: res.held, message: res.message, moderationEventId: res.moderationEventId });
    }
    case "history": case "thread": case "search": {
      const r = resolveRoom(c, m.room); if (!r) return;
      if (!roomAccess(r.viewer, ent, r.room).canRead) return send(c, { t: "error", code: "forbidden", error: "No access." });
      const messages = listMessages(r.viewer, r.room, { before: m.t === "history" ? String(m.before ?? "") || undefined : undefined, parentId: m.t === "thread" ? String(m.parentId) : undefined, q: m.t === "search" ? String(m.q ?? "").slice(0, 80) : undefined });
      return send(c, { t: m.t, roomId: r.room.id, parentId: m.parentId ?? null, q: m.q ?? null, messages });
    }
    case "typing": {
      const r = resolveRoom(c, m.room); if (!r || !c.typing || !c.rooms.has(r.room.id)) return;
      for (const o of clients) if (o !== c && o.rooms.has(r.room.id)) send(o, { t: "typing", roomId: r.room.id, name: c.name });
      return;
    }
    case "read": {
      const r = resolveRoom(c, m.room); if (r && c.rooms.has(r.room.id)) markRoomRead(c.userId, r.room.id);
      return;
    }
    case "react": {
      try { toggleReaction(viewerOf(c), ent, String(m.messageId), String(m.emoji)); }
      catch (e) { send(c, { t: "error", code: "reaction", error: (e as Error).message }); }
      return;
    }
    case "delete": {
      try { deleteOwnMessage(c.userId, String(m.messageId)); } catch (e) { send(c, { t: "error", error: (e as Error).message }); }
      return;
    }
    case "pin": case "remove": {
      const msg = one<{ room_id: string }>("SELECT room_id FROM messages WHERE id = ?", String(m.messageId));
      const room = msg && getRoom(msg.room_id);
      if (!room || !roomAccess(viewerOf(c), ent, room).isModerator) return send(c, { t: "error", code: "forbidden", error: "Only room hosts can do that." });
      if (m.t === "pin") setPinned(String(m.messageId), Boolean(m.pinned));
      else setContentStatus("message", String(m.messageId), "removed");
      audit(c.userId, `message.${m.t === "pin" ? (m.pinned ? "pinned" : "unpinned") : "removed"}`, { type: "message", id: String(m.messageId) });
      return;
    }
  }
}

export function attachRealtime(server: Server) {
  server.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
    // A visitor dropping the connection mid-handshake must not take the whole server down.
    socket.on("error", () => socket.destroy());
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws") return rejectUpgrade(socket, 404, "Not Found");
    const origin = req.headers.origin;
    const allowedHosts = new Set([req.headers.host, new URL(runtime.baseUrl).host]);
    if (origin && !allowedHosts.has(URL.parse(origin)?.host)) return rejectUpgrade(socket, 403, "Forbidden");
    const token = parseCookies(req.headers.cookie).kuhu_sid ?? "";
    const s = loadSession(token);
    if (!s) return rejectUpgrade(socket, 401, "Unauthorized");
    const ws = acceptUpgrade(req, socket);
    if (!ws) return;
    const profile = getProfile(s.user.id);
    const c: Client = { ws, token, userId: s.user.id, name: profile?.display_name ?? "Member", avatar: profile?.avatar ?? "circle", typing: Boolean(profile?.typing_indicators), rooms: new Set() };
    clients.add(c);
    ws.on("message", (text: string) => { try { handle(c, text); } catch (e) { console.error("[ws]", e); send(c, { t: "error", error: "Something went wrong." }); } });
    ws.on("close", () => { clients.delete(c); for (const r of c.rooms) broadcastPresence(r); });
    send(c, { t: "hello", userId: c.userId });
  });

  const beat = setInterval(() => {
    for (const c of clients) {
      if (!c.ws.alive) { c.ws.terminate(); continue; }
      c.ws.alive = false;
      c.ws.ping();
    }
  }, 30_000);
  beat.unref();
  server.on("close", () => clearInterval(beat));
}

bus.onEvent("room:message", (roomId, msg) => deliver(roomId, "message", msg));
bus.onEvent("room:message-updated", (roomId, msg) => deliver(roomId, "update", msg));
bus.onEvent("notification", (userId, payload) => { for (const c of clients) if (c.userId === userId) send(c, { t: "notification", ...payload }); });
bus.onEvent("user:sessions-revoked", (userId) => {
  for (const c of clients) if (c.userId === userId && !loadSession(c.token)) c.ws.close(4001, "Session ended");
});
bus.onEvent("entitlements:changed", (userId) => {
  for (const c of clients) {
    if (userId && c.userId !== userId) continue;
    const viewer = viewerOf(c);
    const ent = getEntitlements(c.userId);
    for (const roomId of [...c.rooms]) {
      const room = getRoom(roomId);
      if (!room || !roomAccess(viewer, ent, room).canRead) {
        c.rooms.delete(roomId);
        send(c, { t: "revoked", roomId, reason: "Your access to this room has changed." });
        broadcastPresence(roomId);
      }
    }
  }
});

export const connectedClients = () => clients.size;
