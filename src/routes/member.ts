import { all, one, parseJson, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { fmtDate, fmtDateTime, fmtLongDateTime, fmtTime, money, relative } from "../lib/format.ts";
import { HttpError, type Context, type Router } from "../lib/http.ts";
import { html, raw } from "../lib/html.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { hit } from "../lib/ratelimit.ts";
import { circleAccess, listRoomsForViewer, type CircleRow } from "../domain/community.ts";
import { articleAccess, CATEGORIES, getArticleBySlug, incrementViews, listPublished, savedArticleIds, toggleSaved } from "../domain/content.ts";
import { hasAnyAccess, hasFeature } from "../domain/entitlements.ts";
import { bookEvent, bookingFor, bookingsFor, bookingsThisMonth, cancelBooking, eventAccess, getEventBySlug, KIND_LABEL, seatsTaken, upcomingEvents } from "../domain/events.ts";
import { createReport, fileAppeal, moderationHistory } from "../domain/moderation.ts";
import { markAllRead } from "../domain/notify.ts";
import { getPlan } from "../domain/plans.ts";
import { getSetting } from "../domain/settings.ts";
import { STATUS_LABEL, currentSubscription } from "../domain/subscriptions.ts";
import { createTicket, ticketReplies, ticketsFor } from "../domain/support.ts";
import { AVATARS, getProfile, INTERESTS, recordConsent } from "../domain/users.ts";
import { memberPage } from "../views/layout.ts";
import { cardImage } from "../views/media.ts";
import { mediaUrlById } from "../domain/media.ts";
import { avatar, backLink, card, checkbox, csrf, emptyState, field, pageHead, pill, postButton, stat, statusPill } from "../views/ui.ts";
import { ent, renderLocked, requireFeature, requireOnboarded, requireUser } from "./guards.ts";

export function registerMember(r: Router) {
  // ------------------------------------------------------------ home
  r.get("/home", requireOnboarded, (ctx) => {
    const e = ent(ctx);
    const u = ctx.user!;
    const profile = getProfile(u.id);
    const interests = parseJson<string[]>(profile?.interests, []);
    const sub = e.preview ? undefined : currentSubscription(u.id);
    const hour = Number(new Date(clock.ms() + 5.5 * 3_600_000).getUTCHours());
    const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";

    if (!e.membership) {
      const lapsed = sub && ["expired", "canceled", "refunded", "disputed"].includes(sub.status) ? sub : undefined;
      return ctx.html(memberPage(ctx, e, { title: "My KUHU", active: "home" }, html`
${pageHead(`${greeting}, ${u.displayName}.`, lapsed ? html`Your ${getPlan(lapsed.plan_id)?.label} membership is ${STATUS_LABEL[lapsed.status].toLowerCase()}. Your account, receipts and history remain here.` : "Welcome. Choose a membership to open the rooms, circles and experiences.")}
<div class="panel highlight" data-reveal><h2>${lapsed ? "Return to KUHU" : "Begin your membership"}</h2><p>${lapsed ? "Rejoin at any time — your profile and history are just as you left them." : "Every tier is held with the same care. Start small and change any time."}</p>
<div class="card-actions"><a class="btn primary" href="/membership">Explore Membership</a><a class="btn" href="/account/membership">Receipts & billing</a>${lapsed?.status === "disputed" ? html`<a class="btn" href="/contact">Contact care</a>` : ""}</div></div>
<section class="section-tight"><h2 class="section-sub">From the journal</h2><div class="cards-grid">${listPublished({ visibility: ["public"], limit: 3 }).map((a) => card({ symbol: a.symbol, title: a.title, href: `/journal/${a.slug}`, body: a.excerpt, meta: [a.category] }))}</div></section>`));
    }

    const upcoming = e.preview ? [] : bookingsFor(u.id, "upcoming").slice(0, 3);
    const rooms = hasFeature(e, "chat") && !e.preview ? listRoomsForViewer(u, e).filter((x) => x.access.canRead && x.unread > 0).slice(0, 4) : [];
    const circles = hasFeature(e, "circles")
      ? all<CircleRow>("SELECT * FROM circles WHERE status = 'active' ORDER BY (CASE WHEN topic IN (SELECT value FROM json_each(?)) THEN 0 ELSE 1 END), name LIMIT 3", JSON.stringify(interests))
        .filter((c) => !circleAccess(u, e, c).isMember)
      : [];
    const saved = e.preview ? [] : all<{ slug: string; title: string; category: string; symbol: string }>("SELECT a.slug, a.title, a.category, a.symbol FROM saved_articles s JOIN articles a ON a.id = s.article_id WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT 4", u.id);
    const limit = e.features.events?.limit ?? null;
    const recentBenefits = all<{ label: string; description: string; member_path: string }>("SELECT label, description, member_path FROM features WHERE member_path IS NOT NULL ORDER BY sort_order").filter((_f, i) => i < 0);
    void recentBenefits;

    ctx.html(memberPage(ctx, e, { title: "Home", active: "home" }, html`
${pageHead(`${greeting}, ${u.displayName}.`, html`${e.membership.planLabel} member · ${e.membership.cancelAtPeriodEnd ? html`access through <strong>${fmtDate(e.membership.accessThrough)}</strong>` : e.membership.status === "past_due" ? html`<strong>renewal due</strong> — <a href="/account/membership">renew now</a>` : html`renews ${fmtDate(e.membership.accessThrough)}`}${e.membership.status === "trialing" ? " (trial)" : ""}`)}
${e.suspended ? html`<div class="notice flash-error">Your community access is suspended. <a href="/appeals">View or appeal</a>.</div>` : ""}
<div class="stat-grid four">
  ${stat(upcoming.length, "upcoming reservations", { count: true })}
  ${stat(limit === null ? "∞" : Math.max(0, limit - (e.preview ? 0 : bookingsThisMonth(u.id))), "bookings left this month")}
  ${stat(rooms.reduce((s, x) => s + x.unread, 0), "unread in your rooms", { count: true })}
  ${stat(saved.length, "saved pieces", { count: true })}
</div>
<div class="dash-grid">
  <section class="panel" data-reveal><div class="panel-head"><h2>Your upcoming</h2><a href="/calendar" class="text-link">Calendar →</a></div>
    ${upcoming.length ? html`<div class="list">${upcoming.map((b) => html`<a class="list-item" href="/calendar/${b.slug}"><div><h4>${b.title}</h4><p>${fmtLongDateTime(b.starts_at)} · ${b.mode === "online" ? "Online" : b.location}</p></div>${statusPill(b.status)}</a>`)}</div>` : emptyState("Nothing booked yet.", html`<a class="btn small" href="/calendar">Browse the calendar</a>`)}
  </section>
  <section class="panel" data-reveal><div class="panel-head"><h2>Room activity</h2>${hasFeature(e, "chat") ? html`<a href="/rooms" class="text-link">Rooms →</a>` : ""}</div>
    ${!hasFeature(e, "chat") ? html`<p>Member chat rooms open with Plus and above.</p><a class="btn small" href="/membership">Compare tiers</a>` : rooms.length ? html`<div class="list">${rooms.map((x) => html`<a class="list-item" href="/rooms/${x.room.slug}"><div><h4>${x.room.symbol} ${x.room.name}</h4><p>${x.members} members</p></div><span class="badge">${x.unread} new</span></a>`)}</div>` : emptyState("You're all caught up.")}
  </section>
  ${circles.length ? html`<section class="panel" data-reveal><div class="panel-head"><h2>Circles you might like</h2><a href="/circles" class="text-link">All circles →</a></div>
    <div class="list">${circles.map((c) => html`<a class="list-item" href="/circles/${c.slug}"><div><h4>${c.symbol} ${c.name}</h4><p>${c.description}</p></div></a>`)}</div></section>` : ""}
  <section class="panel" data-reveal><div class="panel-head"><h2>Saved to read</h2>${hasAnyAccess(e, "journal") ? html`<a href="/library" class="text-link">Library →</a>` : ""}</div>
    ${saved.length ? html`<div class="list">${saved.map((a) => html`<a class="list-item" href="/library/${a.slug}"><div><h4>${a.symbol} ${a.title}</h4><p>${a.category}</p></div></a>`)}</div>` : emptyState("Save pieces from the library to find them here.")}
  </section>
  <section class="panel" data-reveal><div class="panel-head"><h2>Your benefits</h2><a href="/account/membership" class="text-link">Membership →</a></div>
    <ul class="benefit-list">${Object.entries(e.features).map(([key, g]) => {
      const f = one<{ label: string; member_path: string | null }>("SELECT label, member_path FROM features WHERE key = ?", key);
      return f ? html`<li><a href="${f.member_path ?? "#"}">${f.label}</a>${g.mode === "preview" ? pill("preview") : g.limit !== null ? pill(`${g.limit}/month`, "info") : ""}</li>` : "";
    })}</ul>
  </section>
</div>`));
  });

  // ------------------------------------------------------------ onboarding
  r.get("/onboarding", requireUser, (ctx) => {
    const p = getProfile(ctx.user!.id)!;
    const interests = parseJson<string[]>(p.interests, []);
    ctx.html(memberPage(ctx, ent(ctx), { title: "Welcome", active: "home" }, html`
${pageHead("Welcome to KUHU", "A few choices so KUHU feels like yours. Everything here can be changed later.")}
<form class="form-shell wide" method="post" action="/onboarding">${csrf(ctx)}
  <fieldset><legend>How you appear</legend><div class="form-grid">
    ${field({ label: "Display name", name: "display_name", value: p.display_name, required: true, maxlength: 60 })}
    ${field({ label: "City (optional)", name: "city", value: p.city, maxlength: 60, autocomplete: "address-level2" })}
    <div class="field full"><span class="label">Avatar</span><div class="avatar-picker">${Object.entries(AVATARS).map(([k, glyph]) => html`<label><input type="radio" name="avatar" value="${k}" ${p.avatar === k ? raw("checked") : ""}><span class="avatar avatar-lg">${glyph}</span></label>`)}</div></div>
    ${field({ label: "A line about you (optional)", name: "bio", type: "textarea", rows: 3, value: p.bio, full: true, maxlength: 400 })}
  </div></fieldset>
  <fieldset><legend>What draws you here</legend><div class="chip-checks">${INTERESTS.map((i) => html`<label class="chip-check"><input type="checkbox" name="interests" value="${i}" ${interests.includes(i) ? raw("checked") : ""}><span>${i}</span></label>`)}</div></fieldset>
  <fieldset><legend>Privacy & safety</legend><div class="checks">
    ${checkbox("directory_opt_in", "List me in the member directory", Boolean(p.directory_opt_in), { hint: "Only members with directory access can see it. Off by default." })}
    ${checkbox("show_city", "Show my city on my profile", Boolean(p.show_city))}
    ${checkbox("typing_indicators", "Show when I'm typing in rooms", Boolean(p.typing_indicators))}
    ${field({ label: "Who may message me privately", name: "dm_preference", type: "select", value: p.dm_preference, options: [["nobody", "Nobody (default)"], ["members", "Fellow members"]] })}
  </div></fieldset>
  <fieldset><legend>House rules</legend><div class="notice"><ol class="rules"><li>Listen generously.</li><li>Keep confidences.</li><li>Be kind, be specific.</li><li>No selling or spam.</li><li>Protect privacy.</li></ol><a href="/community-guidelines" target="_blank">Read the full guidelines</a></div>
    ${checkbox("rules", "I'll hold KUHU spaces with care and follow the community guidelines.", Boolean(p.rules_accepted_at), { required: true })}</fieldset>
  <div class="form-actions"><button class="btn primary" type="submit">Enter KUHU</button></div>
</form>`));
  });

  r.post("/onboarding", requireUser, (ctx) => {
    if (!ctx.bool("rules")) { ctx.setFlash("Please accept the community guidelines to continue.", "error"); return ctx.redirect("/onboarding"); }
    const interests = ctx.arr("interests").filter((i) => INTERESTS.includes(i));
    const avatarKey = ctx.str("avatar") in AVATARS ? ctx.str("avatar") : "circle";
    const now = clock.iso();
    run(`UPDATE user_profiles SET display_name = ?, city = ?, avatar = ?, bio = ?, interests = ?, directory_opt_in = ?, show_city = ?, typing_indicators = ?, dm_preference = ?,
         rules_accepted_at = COALESCE(rules_accepted_at, ?), onboarded_at = COALESCE(onboarded_at, ?), updated_at = ? WHERE user_id = ?`,
      ctx.str("display_name", 60) || ctx.user!.displayName, ctx.str("city", 60), avatarKey, ctx.str("bio", 400), JSON.stringify(interests),
      ctx.bool("directory_opt_in"), ctx.bool("show_city"), ctx.bool("typing_indicators"), ctx.str("dm_preference") === "members" ? "members" : "nobody", now, now, now, ctx.user!.id);
    recordConsent(ctx.user!.id, ctx.user!.email, "community_rules", true, "onboarding");
    recordConsent(ctx.user!.id, ctx.user!.email, "directory", ctx.bool("directory_opt_in"), "onboarding");
    ctx.setFlash("Welcome in.");
    ctx.redirect("/home");
  });

  // ------------------------------------------------------------ calendar & bookings
  r.get("/calendar", requireFeature("events"), (ctx) => {
    const e = ent(ctx);
    const kind = ctx.query.get("kind") ?? "";
    const events = upcomingEvents({ kind: kind in KIND_LABEL ? kind : undefined });
    const mine = e.preview ? [] : bookingsFor(ctx.user!.id, "upcoming");
    const limit = e.features.events?.limit ?? null;
    ctx.html(memberPage(ctx, e, { title: "Calendar", active: "events" }, html`
${pageHead("Calendar", limit === null ? "Unlimited bookings with your membership." : `${Math.max(0, limit - (e.preview ? 0 : bookingsThisMonth(ctx.user!.id)))} of ${limit} bookings left this month.`)}
${mine.length ? html`<section class="panel"><h2>Your reservations</h2><div class="list">${mine.map((b) => html`<a class="list-item" href="/calendar/${b.slug}"><div><h4>${b.symbol} ${b.title}</h4><p>${fmtLongDateTime(b.starts_at)}${b.guests ? ` · +${b.guests} guest${b.guests > 1 ? "s" : ""}` : ""}</p></div>${statusPill(b.status)}</a>`)}</div></section>` : ""}
<div class="filter-row spaced">${["", ...Object.keys(KIND_LABEL)].map((k) => html`<a class="filter-chip ${kind === k ? "active" : ""}" href="/calendar${k ? `?kind=${k}` : ""}">${k ? KIND_LABEL[k as keyof typeof KIND_LABEL] : "All"}</a>`)}</div>
${events.length ? html`<div class="cards-grid">${events.map((ev) => {
      const a = eventAccess(ctx.user, e, ev);
      const b = e.preview ? undefined : bookingFor(ev.id, ctx.user!.id);
      const left = ev.capacity === null ? null : Math.max(0, ev.capacity - seatsTaken(ev.id));
      return card({
        image: cardImage(ev.image_media_id, ev.title), symbol: ev.symbol, title: ev.title, href: `/calendar/${ev.slug}`, locked: !a.canBook && !(b && b.status !== "canceled"),
        meta: [fmtLongDateTime(ev.starts_at), ev.mode === "online" ? "Online" : ev.city, KIND_LABEL[ev.kind], ...(left !== null ? [left ? `${left} places` : "Waitlist"] : [])],
        body: ev.summary, actions: html`${b && b.status !== "canceled" ? statusPill(b.status) : ""}<a class="btn small" href="/calendar/${ev.slug}">${b && b.status !== "canceled" ? "View" : "Details"}</a>`,
      });
    })}</div>` : emptyState("No upcoming experiences in this category.")}`));
  });

  r.get("/calendar/:slug", requireFeature("events"), (ctx) => {
    const e = ent(ctx);
    const ev = getEventBySlug(ctx.params.slug);
    if (!ev || ev.status === "draft") throw new HttpError(404, "Event not found.");
    const b = e.preview ? undefined : bookingFor(ev.id, ctx.user!.id);
    const active = b && b.status !== "canceled" ? b : undefined;
    const a = eventAccess(ctx.user, e, ev);
    const left = ev.capacity === null ? null : Math.max(0, ev.capacity - seatsTaken(ev.id));
    ctx.html(memberPage(ctx, e, { title: ev.title, active: "events" }, html`
${backLink("/calendar", "Calendar")}
${pageHead(ev.title, `${KIND_LABEL[ev.kind]} · hosted by ${ev.host_name}`)}
<div class="split">
  <div class="panel"><div class="prose">${raw(renderMarkdown(ev.description))}</div></div>
  <aside class="panel">
    <ul class="detail-list">
      <li><span>When</span>${fmtLongDateTime(ev.starts_at)} – ${fmtTime(ev.ends_at)}</li>
      <li><span>Where</span>${ev.mode === "online" ? (active?.status === "confirmed" ? html`<a href="${ev.online_url}" rel="noopener" target="_blank">Join online</a>` : "Online — link appears once confirmed") : ev.location}</li>
      <li><span>Places</span>${left === null ? "Open" : left ? `${left} of ${ev.capacity} left` : "Full — waitlist open"}</li>
      ${ev.price ? html`<li><span>Contribution</span>${money(ev.price)}, payable at the event</li>` : ""}
      ${ev.guest_allowance ? html`<li><span>Guests</span>Up to ${ev.guest_allowance}</li>` : ""}
      <li><span>Cancellation</span>Until ${ev.cancel_cutoff_hours}h before the start</li>
    </ul>
    ${ev.status === "canceled" ? html`<div class="notice">This event has been canceled.</div>` : active ? html`
      <div class="ticket" data-reveal><span class="ticket-label">${active.status === "confirmed" ? "Your place is confirmed" : "You're on the waitlist"}</span>
        <strong class="ticket-code">${active.code}</strong><span class="hint">Show this code at check-in.</span>${active.checked_in_at ? html`<span class="pill pill-ok">Checked in ${fmtTime(active.checked_in_at)}</span>` : ""}</div>
      ${postButton(ctx, `/calendar/${ev.slug}/cancel`, active.status === "waitlisted" ? "Leave waitlist" : "Cancel my place", { className: "btn small ghost", confirm: "Cancel this reservation?" })}`
      : a.canBook ? html`<form method="post" action="/calendar/${ev.slug}/book" class="book-form">${csrf(ctx)}
        ${ev.guest_allowance ? field({ label: "Guests", name: "guests", type: "number", value: 0, min: 0, max: ev.guest_allowance }) : ""}
        <button class="btn primary" type="submit">${left === 0 ? "Join the waitlist" : "Reserve a place"}</button>
        ${a.remainingThisMonth !== null ? html`<p class="hint">${a.remainingThisMonth} booking${a.remainingThisMonth === 1 ? "" : "s"} left this month.</p>` : ""}</form>`
      : html`<div class="notice">${a.reason}</div>${a.reason.includes("tier") || a.reason.includes("included") ? html`<a class="btn small" href="/membership">Compare tiers</a>` : ""}`}
  </aside>
</div>`));
  });

  r.post("/calendar/:slug/book", requireFeature("events"), (ctx) => {
    const ev = getEventBySlug(ctx.params.slug);
    if (!ev) throw new HttpError(404, "Event not found.");
    if (ent(ctx).preview) throw new HttpError(403, "Preview mode is read-only.");
    try {
      const b = bookEvent(ctx.user!, ent(ctx), ev, ctx.int("guests"));
      ctx.setFlash(b.status === "confirmed" ? "Your place is reserved." : "The event is full — you're on the waitlist and we'll tell you if a place opens.");
    } catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect(`/calendar/${ev.slug}`);
  });

  r.post("/calendar/:slug/cancel", requireFeature("events"), (ctx) => {
    const ev = getEventBySlug(ctx.params.slug);
    if (!ev) throw new HttpError(404, "Event not found.");
    try { cancelBooking(ctx.user!.id, ev); ctx.setFlash("Your reservation has been canceled."); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect(`/calendar/${ev.slug}`);
  });

  // ------------------------------------------------------------ library (members' journal)
  r.get("/library", requireFeature("journal", { allowPreview: true }), (ctx) => {
    const e = ent(ctx);
    const category = ctx.query.get("category") ?? "";
    const q = (ctx.query.get("q") ?? "").slice(0, 80);
    const saved = e.preview ? new Set<string>() : savedArticleIds(ctx.user!.id);
    const items = listPublished({ category: CATEGORIES.includes(category) ? category : undefined, q: q || undefined });
    ctx.html(memberPage(ctx, e, { title: "Library", active: "journal" }, html`
${pageHead("Library", hasFeature(e, "journal") ? "The full members' journal and living library." : "You're previewing the members' library. Upgrade for every piece.")}
<form class="toolbar" method="get" action="/library" role="search"><div class="search-box"><label class="sr-only" for="lq">Search</label><input id="lq" class="input" name="q" value="${q}" placeholder="Search the library"></div>
<div class="filter-row">${["", ...CATEGORIES].map((c) => html`<a class="filter-chip ${category === c ? "active" : ""}" href="/library${c ? `?category=${encodeURIComponent(c)}` : ""}">${c || "All"}</a>`)}</div></form>
${items.length ? html`<div class="cards-grid">${items.map((a) => {
      const d = articleAccess(a, ctx.user, e);
      return card({ image: cardImage(a.cover_media_id, a.title), symbol: a.symbol, title: a.title, href: `/library/${a.slug}`, locked: !d.allowed, meta: [a.category, fmtDate(a.published_at), ...(saved.has(a.id) ? ["Saved"] : [])], body: a.excerpt });
    })}</div>` : emptyState("Nothing matches that search.")}`));
  });

  r.get("/library/:slug", requireFeature("journal", { allowPreview: true }), (ctx) => {
    const e = ent(ctx);
    const a = getArticleBySlug(ctx.params.slug);
    if (!a) throw new HttpError(404, "Not found.");
    const d = articleAccess(a, ctx.user, e);
    if (!d.allowed && !d.teaser) throw new HttpError(404, "Not found.");
    if (d.allowed && a.status === "published") incrementViews(a.id);
    const saved = !e.preview && savedArticleIds(ctx.user!.id).has(a.id);
    ctx.html(memberPage(ctx, e, { title: a.title, active: "journal" }, html`
${backLink("/library", "Library")}
<article class="panel article-panel"><span class="eyebrow">${a.category}</span><h1 class="article-title">${a.title}</h1><p class="hint">${a.author_name} · ${fmtDate(a.published_at)}</p>
${d.allowed ? html`<div class="prose">${raw(renderMarkdown(a.body))}</div>${e.preview ? "" : postButton(ctx, `/library/${a.slug}/save`, saved ? "Saved ✓ — remove" : "Save for later", { className: "btn small" })}`
      : html`<p class="lead">${a.excerpt}</p><div class="notice">${d.reason} <a href="/membership">Compare tiers</a></div>`}
</article>`));
  });

  r.post("/library/:slug/save", requireFeature("journal", { allowPreview: true }), (ctx) => {
    const a = getArticleBySlug(ctx.params.slug);
    if (!a || !articleAccess(a, ctx.user, ent(ctx)).allowed) throw new HttpError(404, "Not found.");
    ctx.setFlash(toggleSaved(ctx.user!.id, a.id) ? "Saved to your library." : "Removed from saved.");
    ctx.redirect(`/library/${a.slug}`);
  });

  // ------------------------------------------------------------ directory (opt-in only)
  r.get("/directory", requireFeature("directory"), (ctx) => {
    if (!getSetting("directory_enabled")) throw new HttpError(404, "The directory is currently closed.");
    if (!hit(`dir:${ctx.user!.id}`, 60, 60_000).ok) throw new HttpError(429, "Please slow down.");
    const q = (ctx.query.get("q") ?? "").trim().slice(0, 60);
    const interest = ctx.query.get("interest") ?? "";
    const page = Math.max(1, Number(ctx.query.get("page") ?? 1));
    const rows = all<{ user_id: string; display_name: string; avatar: string; bio: string; city: string; show_city: number; interests: string; verified_badge: number; photo_media_id: string | null }>(
      `SELECT p.* FROM user_profiles p JOIN users u ON u.id = p.user_id WHERE p.directory_opt_in = 1 AND u.status = 'active'
        AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = p.user_id AND s.status IN ('active','trialing','past_due'))
        ${q ? "AND p.display_name LIKE ?" : ""} ${interest ? "AND p.interests LIKE ?" : ""}
        ORDER BY p.display_name LIMIT 24 OFFSET ?`, ...(q ? [`%${q}%`] : []), ...(interest ? [`%"${interest}"%`] : []), (page - 1) * 24,
    );
    ctx.html(memberPage(ctx, ent(ctx), { title: "Directory", active: "directory" }, html`
${pageHead("Member directory", "Members who have chosen to be listed. Your own listing is controlled from Account → Profile.")}
<form class="toolbar" method="get" action="/directory"><div class="search-box"><label class="sr-only" for="dq">Search by name</label><input id="dq" class="input" name="q" value="${q}" placeholder="Search by name"></div>
${field({ label: "Interest", name: "interest", type: "select", value: interest, options: [["", "Any interest"], ...INTERESTS.map((i) => [i, i] as [string, string])] })}<button class="btn small" type="submit">Search</button></form>
${rows.length ? html`<div class="member-grid">${rows.map((m) => html`<article class="panel member-card" data-reveal>${avatar(m.avatar, m.display_name, "lg", mediaUrlById(m.photo_media_id))}<h3>${m.display_name}${m.verified_badge ? html` <span class="verified" title="Verified">✓</span>` : ""}</h3>
  ${m.show_city && m.city ? html`<p class="hint">${m.city}</p>` : ""}<p>${m.bio}</p><div class="tag-row">${parseJson<string[]>(m.interests, []).map((i) => html`<span class="tag">${i}</span>`)}</div></article>`)}</div>
  <nav class="pager">${page > 1 ? html`<a class="btn small ghost" href="?page=${page - 1}&q=${encodeURIComponent(q)}&interest=${encodeURIComponent(interest)}">← Previous</a>` : html`<span></span>`}${rows.length === 24 ? html`<a class="btn small ghost" href="?page=${page + 1}&q=${encodeURIComponent(q)}&interest=${encodeURIComponent(interest)}">Next →</a>` : ""}</nav>`
      : emptyState("No members match.")}`));
  });

  // ------------------------------------------------------------ passport (private timeline)
  r.get("/passport", requireFeature("passport"), (ctx) => {
    const e = ent(ctx);
    const u = ctx.user!;
    const past = e.preview ? [] : bookingsFor(u.id, "past").filter((b) => b.status === "confirmed");
    const milestones = e.preview ? [] : all<{ type: string; created_at: string; plan_label: string }>(
      "SELECT e.type, e.created_at, p.label AS plan_label FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id JOIN plans p ON p.id = s.plan_id WHERE s.user_id = ? AND e.type IN ('activated','renewed','plan_changed') ORDER BY e.created_at DESC", u.id,
    );
    const joined = all<{ name: string; created_at: string }>("SELECT c.name, m.created_at FROM circle_members m JOIN circles c ON c.id = m.circle_id WHERE m.user_id = ? AND m.status = 'active'", u.id);
    const items = [
      ...past.map((b) => ({ at: b.starts_at, title: b.title, sub: b.checked_in_at ? "Attended" : "Reserved", symbol: b.symbol })),
      ...milestones.map((m) => ({ at: m.created_at, title: m.type === "activated" ? `Became a ${m.plan_label} member` : m.type === "renewed" ? `Renewed ${m.plan_label}` : `Moved to ${m.plan_label}`, sub: "Membership", symbol: "✧" })),
      ...joined.map((j) => ({ at: j.created_at, title: `Joined ${j.name}`, sub: "Circle", symbol: "○" })),
    ].sort((a, b) => b.at.localeCompare(a.at));
    ctx.html(memberPage(ctx, e, { title: "Passport", active: "passport" }, html`
${pageHead("Member Passport", "Your private timeline at KUHU. Only you can see it.")}
<div class="stat-grid">${stat(past.filter((b) => b.checked_in_at).length, "experiences attended", { count: true })}${stat(joined.length, "circles joined", { count: true })}${stat(milestones.length, "milestones", { count: true })}</div>
${items.length ? html`<ol class="timeline">${items.map((i) => html`<li data-reveal><span class="timeline-symbol">${i.symbol}</span><div><h4>${i.title}</h4><p>${i.sub} · ${fmtDate(i.at)}</p></div></li>`)}</ol>` : emptyState("Your story at KUHU starts with your first gathering.")}`));
  });

  // ------------------------------------------------------------ concierge
  r.get("/concierge", requireFeature("concierge"), (ctx) => {
    const requests = ent(ctx).preview ? [] : ticketsFor(ctx.user!.id, "concierge");
    ctx.html(memberPage(ctx, ent(ctx), { title: "Concierge", active: "concierge" }, html`
${pageHead("KUHU Concierge", "Experiences, reservations, expert sessions and small kindnesses — arranged by a person.")}
<div class="split">
  <form class="panel" method="post" action="/concierge">${csrf(ctx)}<h2>New request</h2><div class="form-grid">
    ${field({ label: "What can we arrange?", name: "type", type: "select", options: ["Experience", "Restaurant reservation", "Expert session", "Travel", "Gift", "Something else"] })}
    ${field({ label: "When", name: "when", placeholder: "e.g. Saturday evening" })}
    ${field({ label: "Details", name: "message", type: "textarea", full: true, required: true, maxlength: 3000 })}
  </div><div class="form-actions"><button class="btn primary" type="submit">Send to concierge</button></div></form>
  <section class="panel"><h2>Your requests</h2>${requests.length ? html`<div class="list">${requests.map((t) => html`<details class="list-item column"><summary><div><h4>${t.subject}</h4><p>${t.number} · ${fmtDate(t.created_at)}</p></div>${statusPill(t.status)}</summary>
    <p>${t.body}</p>${ticketReplies(t.id).filter((x) => !x.internal).map((x) => html`<div class="reply"><strong>${x.author ?? "KUHU"}</strong> · ${fmtDateTime(x.created_at)}<p>${x.body}</p></div>`)}</details>`)}</div>` : emptyState("No requests yet.")}</section>
</div>`));
  });

  r.post("/concierge", requireFeature("concierge"), (ctx) => {
    if (ent(ctx).preview) throw new HttpError(403, "Preview mode is read-only.");
    const body = ctx.str("message", 3000);
    if (!body) { ctx.setFlash("Tell us a little about your request.", "error"); return ctx.redirect("/concierge"); }
    const t = createTicket({ kind: "concierge", userId: ctx.user!.id, email: ctx.user!.email, name: ctx.user!.displayName, subject: `${ctx.str("type", 60) || "Request"}${ctx.str("when", 80) ? ` · ${ctx.str("when", 80)}` : ""}`, body, meta: { plan: ent(ctx).membership?.planLabel ?? "" } });
    ctx.setFlash(`Request ${t.number} sent. Your concierge will be in touch.`);
    ctx.redirect("/concierge");
  });

  // ------------------------------------------------------------ notifications
  r.get("/notifications", requireUser, (ctx) => {
    const rows = all<{ id: string; type: string; title: string; body: string; link: string | null; read_at: string | null; created_at: string }>(
      "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100", ctx.user!.id,
    );
    ctx.html(memberPage(ctx, ent(ctx), { title: "Notifications", active: "notifications" }, html`
${pageHead("Notifications", null, rows.some((n) => !n.read_at) ? postButton(ctx, "/notifications/read-all", "Mark all read", { className: "btn small ghost" }) : null)}
${rows.length ? html`<div class="list">${rows.map((n) => html`<a class="list-item ${n.read_at ? "" : "unread"}" href="${n.link ?? "/notifications"}"><div><h4>${n.title}</h4>${n.body ? html`<p>${n.body}</p>` : ""}</div><span class="hint">${relative(n.created_at, clock.ms())}</span></a>`)}</div>` : emptyState("Nothing new. Enjoy the quiet.")}`));
  });
  r.post("/notifications/read-all", requireUser, (ctx) => { markAllRead(ctx.user!.id); ctx.redirect("/notifications"); });

  // ------------------------------------------------------------ reports & appeals
  r.post("/report", requireUser, (ctx) => {
    const type = ctx.str("target_type") as "message" | "post" | "user";
    if (!["message", "post", "user"].includes(type)) throw new HttpError(400, "Unknown report type.");
    if (!hit(`report:${ctx.user!.id}`, 20, 3_600_000).ok) throw new HttpError(429, "You've sent many reports recently. A moderator will review them.");
    const id = createReport({ reporterId: ctx.user!.id, targetType: type, targetId: ctx.str("target_id", 60), reason: ctx.str("reason", 100) || "Other", details: ctx.str("details", 2000) });
    if (ctx.isJson || ctx.req.headers.accept?.includes("application/json")) return ctx.json({ ok: true, duplicate: !id });
    ctx.setFlash(id ? "Thank you. A moderator will review this privately." : "You've already reported this — it's in the review queue.");
    ctx.redirect(String(ctx.str("back", 300)).startsWith("/") ? ctx.str("back", 300) : "/home");
  });

  r.get("/appeals", requireUser, (ctx) => {
    const h = moderationHistory(ctx.user!.id);
    const open = new Set(h.appeals.filter((a) => a.status === "open").flatMap((a) => [a.sanction_id, a.moderation_event_id]));
    ctx.html(memberPage(ctx, ent(ctx), { title: "Appeals", active: "appeals" }, html`
${pageHead("Moderation & appeals", "Decisions affecting your account. A different moderator reviews every appeal.")}
<section class="panel"><h2>Sanctions</h2>${h.sanctions.length ? html`<div class="list">${h.sanctions.map((s) => html`<div class="list-item column"><div class="row-between"><div><h4>${s.type}${s.scope !== "global" ? ` · ${s.scope}` : ""}</h4><p>${s.reason} · ${fmtDateTime(s.created_at)}${s.expires_at ? ` · until ${fmtDateTime(s.expires_at)}` : ""}</p></div>${s.revoked_at ? statusPill("overturned", "lifted") : s.expires_at && s.expires_at < clock.iso() ? statusPill("expired") : statusPill("active")}</div>
  ${!s.revoked_at && !open.has(s.id) ? appealForm(ctx, { sanction_id: s.id }) : open.has(s.id) ? html`<p class="hint">Appeal under review.</p>` : ""}</div>`)}</div>` : emptyState("No sanctions. Thank you for holding KUHU with care.")}</section>
<section class="panel"><h2>Filtered messages</h2>${h.events.length ? html`<div class="list">${h.events.slice(0, 20).map((ev) => html`<div class="list-item column"><div class="row-between"><div><h4>${ev.action === "block" || ev.action === "mute" ? "Not sent" : ev.action === "review" ? "Held for review" : ev.action === "mask" ? "Partly hidden" : "Warning"}</h4><p>“${ev.snippet.slice(0, 140)}” · ${fmtDateTime(ev.created_at)}</p></div></div>
  ${["block", "mute", "review", "mask"].includes(ev.action) && !open.has(ev.id) ? appealForm(ctx, { moderation_event_id: ev.id }) : open.has(ev.id) ? html`<p class="hint">Appeal under review.</p>` : ""}</div>`)}</div>` : emptyState("Nothing has been filtered.")}</section>
<section class="panel"><h2>Your appeals</h2>${h.appeals.length ? html`<div class="list">${h.appeals.map((a) => html`<div class="list-item"><div><h4>${fmtDate(a.created_at)}</h4><p>${a.body}</p>${a.outcome_note ? html`<p><strong>Outcome:</strong> ${a.outcome_note}</p>` : ""}</div>${statusPill(a.status)}</div>`)}</div>` : emptyState("No appeals filed.")}</section>`));
  });

  r.post("/appeals", requireUser, (ctx) => {
    try {
      fileAppeal(ctx.user!.id, { sanctionId: ctx.str("sanction_id", 60) || undefined, moderationEventId: ctx.str("moderation_event_id", 60) || undefined, body: ctx.str("body", 3000) || "Please review this decision." });
      ctx.setFlash("Your appeal has been sent to a moderator.");
    } catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect("/appeals");
  });

  void renderLocked;
}

function appealForm(ctx: Context, hidden: Record<string, string>) {
  return html`<details class="appeal"><summary class="text-link">Appeal this decision</summary><form method="post" action="/appeals">${csrf(ctx)}${Object.entries(hidden).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
  ${field({ label: "Why should this be reconsidered?", name: "body", type: "textarea", rows: 3, required: true, maxlength: 3000 })}<div class="form-actions"><button class="btn small" type="submit">Send appeal</button></div></form></details>`;
}
