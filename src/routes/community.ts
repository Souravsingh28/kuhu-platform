import { all, parseJson, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { fmtDateTime, relative } from "../lib/format.ts";
import { HttpError, type Context, type Router } from "../lib/http.ts";
import { html, type SafeHtml } from "../lib/html.ts";
import {
  blockUser, circleAccess, circleMemberCount, createPost, deleteOwnPost, getCircleBySlug, getRoomBySlug, joinCircle, joinRoom,
  leaveRoom, listMessages, listPosts, listRoomsForViewer, markRoomRead, pinnedMessages, REACTIONS, roomAccess, sendMessage,
  type CircleRow, type MessageView, type PostView,
} from "../domain/community.ts";
import { hasFeature } from "../domain/entitlements.ts";
import { postingBlock } from "../domain/moderation.ts";
import { memberPage } from "../views/layout.ts";
import { avatar, backLink, checkbox, csrf, emptyState, field, pageHead, pill, postButton, statusPill } from "../views/ui.ts";
import { ent, requireFeature, requireOnboarded } from "./guards.ts";

const REPORT_REASONS = ["Harassment or bullying", "Hate or discrimination", "Spam or selling", "Privacy violation", "Self-harm concern", "Something else"];

function reportForm(ctx: Context, type: string, id: string, back: string) {
  return html`<details class="report"><summary>Report</summary><form method="post" action="/report">${csrf(ctx)}<input type="hidden" name="target_type" value="${type}"><input type="hidden" name="target_id" value="${id}"><input type="hidden" name="back" value="${back}">
    ${field({ label: "Reason", name: "reason", type: "select", options: REPORT_REASONS })}${field({ label: "Anything else (optional)", name: "details", type: "textarea", rows: 2, maxlength: 2000 })}
    <button class="btn small" type="submit">Send report</button></form></details>`;
}

function postView(ctx: Context, p: PostView, back: string, canReply: boolean): SafeHtml {
  return html`<article class="post panel ${p.kind === "announcement" ? "announcement" : ""}" id="p-${p.id}" data-reveal>
    <header class="post-head">${avatar(p.author.avatar, p.author.name, "md", p.author.photo)}<div><strong>${p.author.name}</strong>${p.author.verified ? html` <span class="verified" title="Verified">✓</span>` : ""}<span class="hint">${relative(p.createdAt, clock.ms())}</span></div>
      <div class="post-flags">${p.pinned ? pill("Pinned", "info") : ""}${p.kind === "announcement" ? pill("Announcement", "info") : ""}${p.status === "pending_review" ? pill("Awaiting review", "warn") : ""}${p.status === "masked" ? pill("Partly hidden", "warn") : ""}</div></header>
    <p class="post-body">${p.body}</p>
    <div class="post-actions">${p.mine ? postButton(ctx, `/feed/${p.id}/delete`, "Delete", { className: "link-button", confirm: "Delete this post?", fields: { back } }) : reportForm(ctx, "post", p.id, back)}</div>
    ${p.replies.length ? html`<div class="replies">${p.replies.map((r) => html`<div class="reply-item">${avatar(r.author.avatar, r.author.name, "sm", r.author.photo)}<div><strong>${r.author.name}</strong> <span class="hint inline">${relative(r.createdAt, clock.ms())}</span>${r.status === "pending_review" ? pill("Awaiting review", "warn") : ""}<p>${r.body}</p></div></div>`)}</div>` : ""}
    ${canReply ? html`<form method="post" action="/feed/${p.id}/reply" class="reply-form">${csrf(ctx)}<input type="hidden" name="back" value="${back}"><label class="sr-only" for="r-${p.id}">Reply</label><input id="r-${p.id}" class="input" name="body" placeholder="Reply with care…" maxlength="5000" required><button class="btn small" type="submit">Reply</button></form>` : ""}
  </article>`;
}

function composer(ctx: Context, action: string, placeholder: string, extra?: SafeHtml) {
  const block = postingBlock(ctx.user!.id);
  if (block.blocked) return html`<div class="notice">You can't post right now (${block.reason}${block.until ? ` until ${fmtDateTime(block.until)}` : ""}). <a href="/appeals">Appeal</a></div>`;
  return html`<form class="panel composer-form" method="post" action="${action}">${csrf(ctx)}<label class="sr-only" for="composer">${placeholder}</label>
    <textarea id="composer" name="body" rows="3" maxlength="5000" placeholder="${placeholder}" required></textarea>
    <div class="form-actions">${extra ?? ""}<button class="btn primary small" type="submit">Share</button></div></form>`;
}

function handlePostResult(ctx: Context, res: ReturnType<typeof createPost>, back: string) {
  if (!res.ok) ctx.setFlash(res.error ?? "Could not post.", "error");
  else ctx.setFlash(res.warning ?? "Shared.", res.held ? "info" : "success");
  ctx.redirect(back);
}

export function renderMessage(m: MessageView): SafeHtml {
  return html`<article class="msg ${m.isAnnouncement ? "is-announcement" : ""} ${m.status}" id="m-${m.id}" data-id="${m.id}">
    ${avatar(m.author.avatar, m.author.name, "sm", m.author.photo)}
    <div class="msg-main"><header class="msg-meta"><strong>${m.author.name}</strong><time datetime="${m.createdAt}">${fmtDateTime(m.createdAt)}</time>
      ${m.status === "pending_review" ? pill("Awaiting review", "warn") : ""}${m.pinned ? pill("Pinned", "info") : ""}</header>
    <p class="msg-text">${m.body}</p>
    ${m.reactions.length ? html`<div class="msg-reactions">${m.reactions.map((r) => html`<span class="reaction">${r.emoji} ${r.count}</span>`)}</div>` : ""}
    ${m.replyCount ? html`<span class="hint">${m.replyCount} repl${m.replyCount === 1 ? "y" : "ies"}</span>` : ""}</div>
  </article>`;
}

export function registerCommunity(r: Router) {
  // ------------------------------------------------------------ feed
  r.get("/feed", requireFeature("feed"), (ctx) => {
    const e = ent(ctx);
    const posts = listPosts(ctx.user!, null);
    const staff = ctx.user!.caps.has("community.write");
    ctx.html(memberPage(ctx, e, { title: "Community feed", active: "feed" }, html`
${pageHead("Community feed", "Conversations, announcements and notes from KUHU members.")}
${e.preview ? "" : composer(ctx, "/feed", "Share something with KUHU…", staff ? checkbox("announcement", "Post as announcement", false) : undefined)}
<div class="feed">${posts.length ? posts.map((p) => postView(ctx, p, "/feed", !e.preview)) : emptyState("Be the first to share something.")}</div>`));
  });

  r.post("/feed", requireFeature("feed"), (ctx) => {
    const announce = ctx.bool("announcement") && ctx.user!.caps.has("community.write");
    handlePostResult(ctx, createPost(ctx.user!, { circleId: null, body: ctx.str("body", 5000), kind: announce ? "announcement" : "post" }), "/feed");
  });

  r.post("/feed/:id/reply", requireOnboarded, (ctx) => {
    const back = ctx.str("back", 200).startsWith("/") ? ctx.str("back", 200) : "/feed";
    const parent = all<{ circle_id: string | null }>("SELECT circle_id FROM posts WHERE id = ?", ctx.params.id)[0];
    if (!parent) throw new HttpError(404, "Post not found.");
    const e = ent(ctx);
    if (parent.circle_id) {
      const c = all<CircleRow>("SELECT * FROM circles WHERE id = ?", parent.circle_id)[0];
      if (!c || !circleAccess(ctx.user, e, c).isMember) throw new HttpError(403, "Join this circle to reply.");
    } else if (!hasFeature(e, "feed")) throw new HttpError(403, "The feed isn't part of your membership.");
    handlePostResult(ctx, createPost(ctx.user!, { circleId: parent.circle_id, parentId: ctx.params.id, body: ctx.str("body", 5000) }), `${back}#p-${ctx.params.id}`);
  });

  r.post("/feed/:id/delete", requireOnboarded, (ctx) => {
    try { deleteOwnPost(ctx.user!.id, ctx.params.id); ctx.setFlash("Post deleted."); } catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect(ctx.str("back", 200).startsWith("/") ? ctx.str("back", 200) : "/feed");
  });

  r.post("/block/:userId", requireOnboarded, (ctx) => {
    blockUser(ctx.user!.id, ctx.params.userId);
    ctx.setFlash("You won't see this member's messages or posts any more.");
    ctx.redirect(ctx.str("back", 200).startsWith("/") ? ctx.str("back", 200) : "/home");
  });

  // ------------------------------------------------------------ circles
  r.get("/circles", requireFeature("circles"), (ctx) => {
    const e = ent(ctx);
    const circles = all<CircleRow>("SELECT * FROM circles WHERE status = 'active' ORDER BY name");
    ctx.html(memberPage(ctx, e, { title: "Circles", active: "circles" }, html`
${pageHead("KUHU Circles", "Small curated groups around shared interests. Hosts keep each circle warm and safe.")}
<div class="cards-grid">${circles.map((c) => {
      const a = circleAccess(ctx.user, e, c);
      return html`<article class="card ${a.canView ? "" : "is-locked"}" data-reveal><div class="card-visual"><span class="card-symbol">${c.symbol}</span>${a.isMember ? html`<span class="card-badge">Joined</span>` : ""}</div>
      <div class="card-content"><h3><a class="card-link" href="/circles/${c.slug}">${c.name}</a></h3><div class="card-meta"><span>${circleMemberCount(c.id)} members</span><span>${c.join_policy === "open" ? "Open" : c.join_policy === "approval" ? "Host approval" : "Invitation"}</span>${c.city ? html`<span>${c.city}</span>` : ""}</div><p>${c.description}</p>
      <div class="card-actions">${a.isMember ? html`<a class="btn small" href="/circles/${c.slug}">Enter</a>` : a.canJoin && !e.preview ? postButton(ctx, `/circles/${c.slug}/join`, c.join_policy === "approval" ? "Request to join" : "Join circle") : html`<span class="hint">${a.reason}</span>`}</div></div></article>`;
    })}</div>`));
  });

  r.get("/circles/:slug", requireFeature("circles"), (ctx) => {
    const e = ent(ctx);
    const c = getCircleBySlug(ctx.params.slug);
    if (!c || c.status !== "active") throw new HttpError(404, "Circle not found.");
    const a = circleAccess(ctx.user, e, c);
    if (!a.canView) throw new HttpError(403, a.reason);
    const posts = a.isMember ? listPosts(ctx.user!, c.id) : [];
    const back = `/circles/${c.slug}`;
    ctx.html(memberPage(ctx, e, { title: c.name, active: "circles" }, html`
${backLink("/circles", "Circles")}
${pageHead(`${c.symbol} ${c.name}`, c.description, a.isMember ? postButton(ctx, `/circles/${c.slug}/leave`, "Leave circle", { className: "btn small ghost", confirm: "Leave this circle?" }) : a.canJoin && !e.preview ? postButton(ctx, `/circles/${c.slug}/join`, c.join_policy === "approval" ? "Request to join" : "Join circle", { className: "btn small primary" }) : null)}
<div class="split wide-left">
  <div>${a.isMember ? html`${e.preview ? "" : composer(ctx, `/circles/${c.slug}/posts`, `Share with ${c.name}…`)}<div class="feed">${posts.length ? posts.map((p) => postView(ctx, p, back, !e.preview)) : emptyState("No conversations yet — start one.")}</div>` : html`<div class="panel"><p>${a.reason || "Join to see conversations in this circle."}</p></div>`}</div>
  <aside class="panel"><h2>House rules</h2><p>${c.house_rules}</p><ul class="detail-list"><li><span>Members</span>${circleMemberCount(c.id)}</li><li><span>Joining</span>${c.join_policy === "open" ? "Open to eligible members" : c.join_policy === "approval" ? "Host approves requests" : "By invitation"}</li>${c.city ? html`<li><span>Chapter</span>${c.city}</li>` : ""}</ul></aside>
</div>`));
  });

  r.post("/circles/:slug/join", requireFeature("circles"), (ctx) => {
    const c = getCircleBySlug(ctx.params.slug);
    if (!c) throw new HttpError(404, "Circle not found.");
    try { const s = joinCircle(ctx.user!, ent(ctx), c); ctx.setFlash(s === "active" ? `Welcome to ${c.name}.` : "Your request has been sent to the host."); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect(`/circles/${c.slug}`);
  });

  r.post("/circles/:slug/leave", requireFeature("circles"), (ctx) => {
    const c = getCircleBySlug(ctx.params.slug);
    if (!c) throw new HttpError(404, "Circle not found.");
    run("DELETE FROM circle_members WHERE circle_id = ? AND user_id = ? AND role != 'host'", c.id, ctx.user!.id);
    ctx.setFlash(`You've left ${c.name}.`);
    ctx.redirect("/circles");
  });

  r.post("/circles/:slug/posts", requireFeature("circles"), (ctx) => {
    const c = getCircleBySlug(ctx.params.slug);
    if (!c || !circleAccess(ctx.user, ent(ctx), c).isMember) throw new HttpError(403, "Join this circle to post.");
    handlePostResult(ctx, createPost(ctx.user!, { circleId: c.id, body: ctx.str("body", 5000) }), `/circles/${c.slug}`);
  });

  // ------------------------------------------------------------ rooms
  const roomList = (ctx: Context, lounge?: boolean) => {
    const e = ent(ctx);
    const rooms = listRoomsForViewer(ctx.user!, e, { lounge });
    return html`<div class="room-list">${rooms.length ? rooms.map((x) => html`<article class="room-card panel ${x.access.canRead ? "" : "is-locked"}" data-reveal>
      <span class="room-symbol">${x.room.symbol}</span><div class="room-info"><h3>${x.access.canRead ? html`<a href="/rooms/${x.room.slug}">${x.room.name}</a>` : x.room.name}</h3><p>${x.room.description}</p>
      <div class="card-meta"><span>${x.members} members</span>${x.room.announcement_only ? html`<span>Read-only</span>` : ""}${x.room.slow_mode_seconds ? html`<span>Slow mode</span>` : ""}${x.room.lounge ? html`<span>Lounge</span>` : ""}</div></div>
      <div class="room-cta">${x.unread ? html`<span class="badge">${x.unread}</span>` : ""}${x.access.canRead ? html`<a class="btn small" href="/rooms/${x.room.slug}">Enter</a>` : x.access.canJoin && !e.preview ? postButton(ctx, `/rooms/${x.room.slug}/join`, x.room.join_approval ? "Request" : "Join") : html`<span class="hint">${x.access.reason}</span>`}</div>
    </article>`) : emptyState("No rooms available yet.")}</div>`;
  };

  r.get("/rooms", requireFeature("chat"), (ctx) => ctx.html(memberPage(ctx, ent(ctx), { title: "Rooms", active: "chat" }, html`
${pageHead("Rooms", "Hosted, real-time conversations. House rules apply in every room.")}${roomList(ctx, false)}`)));

  r.get("/lounges", requireFeature("lounges"), (ctx) => ctx.html(memberPage(ctx, ent(ctx), { title: "Lounges", active: "lounges" }, html`
${pageHead("Exclusive lounges", "The most private rooms at KUHU.")}${roomList(ctx, true)}`)));

  r.post("/rooms/:slug/join", requireFeature("chat"), (ctx) => {
    const room = getRoomBySlug(ctx.params.slug);
    if (!room) throw new HttpError(404, "Room not found.");
    try { const s = joinRoom(ctx.user!, ent(ctx), room); ctx.setFlash(s === "active" ? `Welcome to ${room.name}.` : "Your request has been sent to the hosts."); if (s === "active") return ctx.redirect(`/rooms/${room.slug}`); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect("/rooms");
  });

  r.post("/rooms/:slug/leave", requireFeature("chat"), (ctx) => {
    const room = getRoomBySlug(ctx.params.slug);
    if (room) leaveRoom(ctx.user!.id, room.id);
    ctx.redirect("/rooms");
  });

  r.get("/rooms/:slug", requireFeature("chat"), (ctx) => {
    const e = ent(ctx);
    const room = getRoomBySlug(ctx.params.slug);
    if (!room) throw new HttpError(404, "Room not found.");
    const access = roomAccess(ctx.user!, e, room);
    if (!access.canRead) {
      if (access.canJoin && !room.join_approval && !e.preview) { joinRoom(ctx.user!, e, room); return ctx.redirect(`/rooms/${room.slug}`); }
      throw new HttpError(403, access.reason);
    }
    const q = (ctx.query.get("q") ?? "").slice(0, 80);
    const messages = listMessages(ctx.user!, room, { q: q || undefined });
    const pinned = pinnedMessages(room, ctx.user!.id);
    if (!e.preview) markRoomRead(ctx.user!.id, room.id);
    const block = postingBlock(ctx.user!.id, room.id);
    const others = listRoomsForViewer(ctx.user!, e).filter((x) => x.access.canRead);
    const topics = parseJson<string[]>(room.topics, []);
    ctx.html(memberPage(ctx, e, { title: room.name, active: room.lounge ? "lounges" : "chat", scripts: ["chat.js"], bodyClass: "chat-page" }, html`
<div class="chat-shell" data-chat data-room="${room.slug}" data-room-id="${room.id}" data-user="${ctx.user!.id}" data-can-post="${access.canPost && !block.blocked && !e.preview ? "1" : "0"}" data-moderator="${access.isModerator ? "1" : "0"}" data-threads="${room.threads_enabled}" data-reactions="${room.reactions_enabled ? REACTIONS.join(" ") : ""}">
  <aside class="chat-rooms" aria-label="Your rooms"><h2 class="chat-side-title">Rooms</h2><ul>${others.map((x) => html`<li><a href="/rooms/${x.room.slug}" class="${x.room.id === room.id ? "active" : ""}"><span>${x.room.symbol}</span>${x.room.name}${x.unread && x.room.id !== room.id ? html`<span class="badge">${x.unread}</span>` : ""}</a></li>`)}</ul></aside>
  <section class="chat-main" aria-label="${room.name}">
    <header class="chat-head"><div><h1>${room.symbol} ${room.name}</h1><p>${room.description}</p></div>
      <form class="chat-search" method="get" action="/rooms/${room.slug}" role="search"><label class="sr-only" for="chat-q">Search messages</label><input id="chat-q" name="q" value="${q}" class="input" placeholder="Search this room"></form></header>
    ${pinned.length ? html`<div class="chat-pinned" data-pinned>${pinned.map((p) => html`<a href="#m-${p.id}" class="pinned-item">✧ ${p.author.name}: ${p.body.slice(0, 90)}</a>`)}</div>` : html`<div class="chat-pinned" data-pinned hidden></div>`}
    <div class="chat-log" data-log role="log" aria-live="polite" aria-relevant="additions">${q ? html`<p class="hint">Results for “${q}” · <a href="/rooms/${room.slug}">clear</a></p>` : ""}${messages.length ? messages.map(renderMessage) : html`<p class="chat-empty">${q ? "No messages match." : "No messages yet. Say hello — gently."}</p>`}</div>
    <div class="chat-typing" data-typing aria-live="polite"></div>
    <div class="chat-thread" data-thread hidden><div class="thread-head"><strong>Thread</strong><button type="button" class="link-button" data-close-thread>Close</button></div><div class="thread-log" data-thread-log></div></div>
    ${e.preview ? html`<p class="notice">Read-only preview.</p>` : block.blocked ? html`<div class="notice">You can't post right now (${block.reason}${block.until ? ` until ${fmtDateTime(block.until)}` : ""}). <a href="/appeals">Appeal</a></div>`
      : !access.canPost ? html`<p class="notice">Only hosts post in this room.</p>`
      : html`<form class="chat-composer" method="post" action="/rooms/${room.slug}/messages" data-composer>${csrf(ctx)}<input type="hidden" name="parent_id" value="" data-parent>
        <div class="replying" data-replying hidden></div>
        <label class="sr-only" for="chat-input">Message ${room.name}</label><textarea id="chat-input" name="body" rows="1" maxlength="2000" placeholder="Message ${room.name}…" required></textarea>
        ${access.isModerator ? html`<label class="check mini"><input type="checkbox" name="announcement" value="1" data-announce><span>Announce</span></label>` : ""}
        <button class="btn primary small" type="submit">Send</button></form>`}
  </section>
  <aside class="chat-info" aria-label="Room details">
    <section><h2 class="chat-side-title">Online</h2><ul class="online-list" data-online><li class="hint">Connecting…</li></ul></section>
    ${topics.length ? html`<section><h2 class="chat-side-title">Topics</h2><div class="tag-row">${topics.map((t) => html`<span class="tag">${t}</span>`)}</div></section>` : ""}
    <section><h2 class="chat-side-title">House rules</h2><p class="hint">${room.rules}</p>${room.slow_mode_seconds ? html`<p class="hint">Slow mode: one message every ${room.slow_mode_seconds}s.</p>` : ""}</section>
    <section>${statusPill(access.isModerator ? "active" : "visible", access.isModerator ? "Host tools on" : "Member")} ${postButton(ctx, `/rooms/${room.slug}/leave`, "Leave room", { className: "link-button" })}</section>
  </aside>
</div>`));
  });

  // No-JavaScript fallback for sending
  r.post("/rooms/:slug/messages", requireFeature("chat"), (ctx) => {
    const room = getRoomBySlug(ctx.params.slug);
    if (!room) throw new HttpError(404, "Room not found.");
    const res = sendMessage(ctx.user!, ent(ctx), room, ctx.str("body", 2000), { parentId: ctx.str("parent_id", 60) || null, announcement: ctx.bool("announcement") });
    if (ctx.isJson || ctx.req.headers.accept?.includes("application/json")) return ctx.json(res, res.ok ? 200 : 422);
    if (!res.ok) ctx.setFlash(res.error ?? "Not sent.", "error");
    else if (res.warning) ctx.setFlash(res.warning, "info");
    ctx.redirect(`/rooms/${room.slug}`);
  });
}
