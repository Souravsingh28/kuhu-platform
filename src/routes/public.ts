import { runtime } from "../config.ts";
import { all, one, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { fmtDate, fmtLongDateTime, fmtTime, money } from "../lib/format.ts";
import { HttpError, type Context, type Router } from "../lib/http.ts";
import { html, raw } from "../lib/html.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { hit } from "../lib/ratelimit.ts";
import { newId, randomToken } from "../lib/security.ts";
import { articleAccess, CATEGORIES, getArticleBySlug, incrementViews, listPublished, type ArticleRow } from "../domain/content.ts";
import { canPurchase, getProductBySlug, listProducts, productVariants } from "../domain/commerce.ts";
import { eventPlanIds, getEventBySlug, KIND_LABEL, seatsTaken, upcomingEvents } from "../domain/events.ts";
import { getPlan, listFeatures, planBenefits, planEntitlements, publicPlans, type PlanRow } from "../domain/plans.ts";
import { getPageBySlug, getSite } from "../domain/site.ts";
import { createTicket } from "../domain/support.ts";
import { recordConsent } from "../domain/users.ts";
import { isPreview, publicPage } from "../views/layout.ts";
import { card, csrf, emptyState, field, hero, priceLine } from "../views/ui.ts";
import { cardImage } from "../views/media.ts";
import { mediaUrlById } from "../domain/media.ts";
import { ent } from "./guards.ts";

const nl2br = (s: string) => s.split("\n").map((l, i) => html`${i ? raw("<br>") : ""}${l}`);

export function validInvitation(code: string | undefined) {
  if (!code) return undefined;
  return one<{ id: string; code: string; kind: string; plan_id: string | null; duration_days: number | null; message: string; max_uses: number; uses: number; expires_at: string | null; email: string | null; redeemed_by: string | null }>(
    "SELECT * FROM invitations WHERE code = ? AND uses < max_uses AND (expires_at IS NULL OR expires_at > ?)", code.trim().toUpperCase(), clock.iso(),
  );
}

/** Plans the visitor may purchase: public ones, plus an invite-only plan unlocked by a valid invitation cookie. */
export function purchasablePlans(ctx: Context): PlanRow[] {
  const plans = publicPlans();
  const inv = validInvitation(ctx.cookies.kuhu_invite);
  if (inv?.kind === "invite" && inv.plan_id && !inv.duration_days) {
    const p = getPlan(inv.plan_id);
    if (p && p.status === "published" && !plans.some((x) => x.id === p.id)) plans.push(p);
  }
  return plans;
}

function articleCard(a: ArticleRow, ctx: Context) {
  const decision = articleAccess(a, ctx.user, ent(ctx));
  return card({
    image: cardImage(a.cover_media_id, a.title), symbol: a.symbol, title: a.title, href: `/journal/${a.slug}`, locked: !decision.allowed,
    meta: [a.category, fmtDate(a.published_at), ...(a.visibility !== "public" ? ["Members"] : [])], body: a.excerpt,
    actions: html`<a class="btn small" href="/journal/${a.slug}">${decision.allowed ? "Read" : "Preview"}</a>`,
  });
}

function eventCard(e: ReturnType<typeof upcomingEvents>[number], memberHref = false) {
  const left = e.capacity === null ? null : Math.max(0, e.capacity - seatsTaken(e.id));
  return card({
    image: cardImage(e.image_media_id, e.title), symbol: e.symbol, title: e.title, href: memberHref ? `/calendar/${e.slug}` : `/events/${e.slug}`,
    meta: [fmtLongDateTime(e.starts_at), e.mode === "online" ? "Online" : e.city || e.location, KIND_LABEL[e.kind], ...(left !== null && left <= 3 ? [left ? `${left} places left` : "Waitlist open"] : [])],
    body: e.summary,
    actions: html`<a class="btn small" href="${memberHref ? `/calendar/${e.slug}` : `/events/${e.slug}`}">Details</a>`,
  });
}

function planCard(p: PlanRow, opts: { cta?: string; href?: string } = {}) {
  return html`<article class="card plan-card ${p.featured ? "featured" : ""}" data-reveal>
    <div class="card-content">
      <span class="plan-badge ${p.badge ? "" : "is-empty"}" ${p.badge ? "" : raw('aria-hidden="true"')}>${p.badge || "·"}</span>
      <h3>${p.label}</h3>
      <p class="plan-short">${p.short_copy}</p>
      ${priceLine(p.monthly_price, p.annual_price, p.currency)}
      ${p.trial_days ? html`<p class="price-alt">${p.trial_days}-day free trial available</p>` : ""}
      <ul class="feature-list">${planBenefits(p).map((b) => html`<li>${b}</li>`)}</ul>
      <div class="card-actions"><a class="btn ${p.featured ? "primary" : ""}" data-plan-link href="${opts.href ?? `/checkout/${p.slug}`}" data-base="${opts.href ?? `/checkout/${p.slug}`}">${opts.cta ?? `Choose ${p.label}`}</a></div>
    </div>
  </article>`;
}

export function registerPublic(r: Router) {
  r.get("/", (ctx) => {
    const preview = isPreview(ctx);
    const h = getSite("hero", preview), sections = getSite("home_sections", preview), cta = getSite("cta", preview), testimonials = getSite("testimonials", preview);
    const plans = publicPlans().slice(0, 4);
    const events = upcomingEvents({ publicOnly: true, limit: 3 });
    const articles = listPublished({ limit: 3 });
    ctx.html(publicPage(ctx, { title: "", page: "home", canonical: `${runtime.baseUrl}/` }, html`
<section class="hero container" data-reveal>
  <span class="hero-badge">${h.badge}</span>
  <h1>${nl2br(h.title)}</h1>
  <p>${h.lead}</p>
  <div class="hero-actions"><a class="btn primary" href="${h.primaryHref}">${h.primaryLabel}</a><a class="btn" href="${h.secondaryHref}">${h.secondaryLabel}</a></div>
</section>
${sections.circles ? html`<section class="section container">
  <h2 class="section-title">Community Circles</h2>
  <div class="cards-grid">
    ${card({ symbol: "○", title: "Mindful Meet-ups", body: "Thoughtful gatherings and slow coffee circles built around presence and real conversation.", actions: html`<a class="btn small" href="/community">View circles</a>` })}
    ${card({ symbol: "◇", title: "Group Art Classes", body: "Non-judgmental creative spaces for tactile making, curiosity and expression.", actions: html`<a class="btn small" href="/events">Explore classes</a>` })}
    ${card({ symbol: "△", title: "Yoga & Flow", body: "Restorative movement, breath and gentle somatic flows for mixed experience levels.", actions: html`<a class="btn small" href="/events">See sessions</a>` })}
  </div>
</section>` : ""}
${sections.plans && plans.length ? html`<section class="section container">
  <h2 class="section-title">Membership</h2>
  <p class="section-lead">Choose the rhythm that fits your season. Every tier is held with the same care.</p>
  <div class="plan-grid">${plans.map((p) => planCard(p))}</div>
  <div class="hero-actions"><a class="btn" href="/membership">Compare memberships</a></div>
</section>` : ""}
${sections.events && events.length ? html`<section class="section container"><h2 class="section-title">Upcoming at KUHU</h2><div class="cards-grid">${events.map((e) => eventCard(e))}</div></section>` : ""}
${sections.discover ? html`<section class="section container">
  <h2 class="section-title">Discover at KUHU</h2>
  <div class="cards-grid">
    ${card({ symbol: "◇", title: "Living Library", body: "Guided practices, reading notes and reflective collections.", href: "/discover" })}
    ${card({ symbol: "○", title: "The Podcast", body: "Conversations with therapists, guides, makers and teachers.", href: "/discover?category=Audio" })}
    ${card({ symbol: "△", title: "KUHU Journal", body: "Short writing on slow living, boundaries, transitions and gentle routines.", href: "/journal" })}
  </div>
</section>` : ""}
${sections.journal && articles.length ? html`<section class="section container"><h2 class="section-title">From the Journal</h2><div class="cards-grid">${articles.map((a) => articleCard(a, ctx))}</div></section>` : ""}
${sections.testimonials && testimonials.length ? html`<section class="section container"><h2 class="section-title">In their words</h2><div class="cards-grid">${testimonials.map((t) => html`<figure class="panel testimonial" data-reveal><blockquote>“${t.quote}”</blockquote><figcaption><strong>${t.name}</strong><span>${t.detail}</span></figcaption></figure>`)}</div></section>` : ""}
<section class="cta-section container" data-reveal><h2 class="section-title">${cta.title}</h2><p>${cta.body}</p><a href="${cta.href}" class="btn-glow">${cta.label}</a></section>`));
  });

  r.get("/story", (ctx) => {
    const s = getSite("story", isPreview(ctx));
    ctx.html(publicPage(ctx, { title: "Our Story", page: "story", description: s.lead }, html`
${hero("Our Story", s.title, s.lead)}
<section class="section container"><div class="split">
  <div class="panel" data-reveal><div class="article-body prose">${raw(renderMarkdown(s.body))}</div></div>
  <div class="panel" data-reveal><h2>Our approach</h2><p>Slow enough to notice. Structured enough to be useful. Human enough to feel warm.</p>
    <ul class="feature-list"><li>Intentional design over endless content.</li><li>Accessibility and clear language over jargon.</li><li>Respect for privacy, agency and personal boundaries.</li><li>Community circles built around listening and connection.</li><li>Creative and movement practices with a low-pressure approach.</li></ul></div>
</div></section>
<section class="cta-section container"><h2 class="section-title">Explore the KUHU experience</h2><p>Join a community circle or start with the living library.</p><div class="hero-actions"><a class="btn primary" href="/membership">Explore Membership</a><a class="btn" href="/discover">Discover</a></div></section>`));
  });

  r.get("/community", (ctx) => {
    const circles = all<{ slug: string; name: string; description: string; symbol: string; join_policy: string }>("SELECT slug, name, description, symbol, join_policy FROM circles WHERE status = 'active' ORDER BY name");
    const rooms = all<{ name: string; description: string; symbol: string; lounge: number }>("SELECT name, description, symbol, lounge FROM rooms WHERE archived = 0 AND access_mode != 'invite' ORDER BY sort_order");
    ctx.html(publicPage(ctx, { title: "Community", page: "community", description: "KUHU Circles and member rooms: small, curated spaces for real connection." }, html`
${hero("Community", "Circles made for real connection.", "Small, curated groups and hosted rooms around art, travel, wellness, literature and local life — open to members according to their tier.", html`<a class="btn primary" href="/membership">Explore Membership</a><a class="btn" href="${ctx.user ? "/circles" : "/enter"}">${ctx.user ? "Go to my circles" : "Enter KUHU"}</a>`)}
<section class="section container"><h2 class="section-title">KUHU Circles</h2><div class="cards-grid">
${circles.map((c) => card({ symbol: c.symbol, title: c.name, body: c.description, meta: [c.join_policy === "open" ? "Open to members" : c.join_policy === "approval" ? "Host approval" : "By invitation"], locked: true }))}
</div></section>
<section class="section container"><h2 class="section-title">Member rooms</h2><p class="section-lead">Real-time rooms with house rules, thoughtful hosts and moderation you can trust.</p><div class="cards-grid">
${rooms.map((rm) => card({ symbol: rm.symbol, title: rm.name, body: rm.description, meta: [rm.lounge ? "Exclusive lounge" : "Member room"], locked: true }))}
</div></section>
<section class="cta-section container"><h2 class="section-title">Our community standards</h2><p>Every space is moderated by people, supported by tools, with a fair appeal process.</p><a class="btn" href="/community-guidelines">Read the guidelines</a></section>`));
  });

  r.get("/experiences", (ctx) => {
    const kinds = [
      ["○", "Personal Consultation", "A first conversation to understand what you are navigating and which KUHU path may fit.", "/consultations", "Request"],
      ["◇", "Community Circles", "Facilitated group spaces for listening, reflection, creativity and connection.", "/community", "Explore"],
      ["△", "Mindful Practice", "Gentle movement, breath and self-guided resources designed for repeat use.", "/discover", "Discover"],
      ["☾", "Private Salons", "Invitation-only evenings and expert AMAs for Privé and Signature members.", "/membership", "Membership"],
      ["✦", "Retreats", "Unhurried days away — forest walks, slow food and stillness.", "/events", "See dates"],
      ["❦", "KUHU Concierge", "Human-led help with experiences, reservations and expert sessions.", "/membership", "Membership"],
    ];
    ctx.html(publicPage(ctx, { title: "Experiences", page: "experiences" }, html`
${hero("Experiences", "Support that meets the moment you are in.", "KUHU experiences combine guided conversation, community connection and mindful practice while keeping everything calm and simple.")}
<section class="section container"><div class="cards-grid">${kinds.map(([s, t, b, href, label]) => card({ symbol: s, title: t, body: b, actions: html`<a class="btn small" href="${href}">${label}</a>` }))}</div></section>`));
  });

  r.get("/discover", (ctx) => {
    const category = ctx.query.get("category") ?? "";
    const q = (ctx.query.get("q") ?? "").slice(0, 80);
    const cats = ["Living Library", "Practice", "Audio"];
    const items = listPublished({ category: cats.includes(category) ? category : undefined, q: q || undefined }).filter((a) => cats.includes(a.category));
    ctx.html(publicPage(ctx, { title: "Discover", page: "discover" }, html`
${hero("Discover", "A living library for gentler days.", "Search KUHU practices, audio and reading. Members unlock the full library.")}
<section class="section container">
  <form class="toolbar" method="get" action="/discover" role="search">
    <div class="search-box"><label class="sr-only" for="q">Search the library</label><input id="q" name="q" value="${q}" placeholder="Search practices, audio and reading" class="input"></div>
    <div class="filter-row">${["", ...cats].map((c) => html`<a class="filter-chip ${category === c ? "active" : ""}" href="/discover${c ? `?category=${encodeURIComponent(c)}` : ""}">${c || "All"}</a>`)}</div>
  </form>
  ${items.length ? html`<div class="cards-grid">${items.map((a) => articleCard(a, ctx))}</div>` : emptyState("No resources match this search.")}
</section>`));
  });

  r.get("/membership", (ctx) => {
    const plans = purchasablePlans(ctx);
    const features = listFeatures();
    const matrix = plans.map((p) => planEntitlements(p.id));
    const e = ent(ctx);
    const cell = (i: number, key: string) => {
      const m = matrix[i][key];
      if (!m) return html`<span class="matrix-no" aria-label="Not included">—</span>`;
      if (m.mode === "preview") return html`<span class="matrix-preview">Preview</span>`;
      return html`<span class="matrix-yes">${m.limit_value !== null ? `${m.limit_value} / month` : features.find((f) => f.key === key)?.kind === "quantity" ? "Unlimited" : "Included"}</span>`;
    };
    ctx.html(publicPage(ctx, { title: "Membership", page: "membership", description: "Compare KUHU membership tiers: Circle, Plus, Privé and Signature." }, html`
${hero("Membership", "Choose the rhythm that fits your season.", "Every tier opens a different set of rooms, circles, salons and experiences. Change or cancel any time — you keep access through the period you've paid for.")}
${e.membership ? html`<div class="container"><div class="notice">You're currently a <strong>${e.membership.planLabel}</strong> member. Choosing another tier shows a prorated quote before anything is charged. <a href="/account/membership">Manage membership</a></div></div>` : ""}
<section class="section container">
  <div class="interval-toggle" role="group" aria-label="Billing interval" hidden data-interval-toggle>
    <button type="button" class="filter-chip active" data-interval="month" aria-pressed="true">Monthly</button>
    <button type="button" class="filter-chip" data-interval="year" aria-pressed="false">Annual — 2 months free</button>
  </div>
  <div class="plan-grid">${plans.map((p) => planCard(p))}</div>
  <p class="section-note">Prices include 18% GST. Payments by UPI, card or netbanking through our payment partner; KUHU never stores card details.</p>
</section>
<section class="section container">
  <h2 class="section-title">Compare tiers</h2>
  <div class="table-wrap"><table class="data-table matrix"><thead><tr><th scope="col">Benefit</th>${plans.map((p) => html`<th scope="col">${p.label}</th>`)}</tr></thead>
  <tbody>${features.map((f) => html`<tr><th scope="row"><span>${f.label}</span><small>${f.description}</small></th>${plans.map((_, i) => html`<td>${cell(i, f.key)}</td>`)}</tr>`)}</tbody></table></div>
</section>
<section class="section-tight container"><div class="split">
  <div class="panel" data-reveal><h2>Give KUHU</h2><p>Gift any tier for a month or a year. Your recipient receives a personal code to redeem.</p><div class="card-actions"><a class="btn" href="/membership/gift">Gift a membership</a></div></div>
  <div class="panel" data-reveal><h2>Have an invitation?</h2><p>Invitation codes unlock founding and private tiers.</p>
    <form method="get" action="/invite" class="newsletter-row"><label class="sr-only" for="invite-code">Invitation code</label><input id="invite-code" name="code" placeholder="FOUNDERS-2026" class="input" required><button class="btn small" type="submit">Use code</button></form></div>
</div></section>`));
  });

  r.get("/membership/gift", (ctx) => {
    const plans = publicPlans();
    ctx.html(publicPage(ctx, { title: "Gift a membership", page: "membership" }, html`
${hero("Gift", "Give someone a little more room.", "Choose a tier and length. We'll email your recipient a personal code with your note.")}
<section class="section container"><form class="form-shell" method="post" action="/checkout/gift">${csrf(ctx)}
  <div class="form-grid">
    ${field({ label: "Membership", name: "plan", type: "select", required: true, options: plans.map((p) => [p.slug, `${p.label} — ${money(p.monthly_price)} / month · ${money(p.annual_price)} / year`] as [string, string]) })}
    ${field({ label: "Length", name: "interval", type: "select", required: true, options: [["month", "One month"], ["year", "One year"]] })}
    ${field({ label: "Recipient's email", name: "email", type: "email", required: true, autocomplete: "off" })}
    ${field({ label: "Recipient's name", name: "name", maxlength: 60 })}
    ${field({ label: "A note (optional)", name: "message", type: "textarea", rows: 3, full: true, maxlength: 400 })}
  </div>
  <div class="form-actions">${ctx.user ? html`<button class="btn primary" type="submit">Continue to secure payment</button>` : html`<a class="btn primary" href="/enter?next=/membership/gift">Enter KUHU to continue</a>`}</div>
</form></section>`));
  });

  r.get("/invite", (ctx) => ctx.redirect(`/invite/${encodeURIComponent((ctx.query.get("code") ?? "").trim().toUpperCase())}`));

  r.get("/invite/:code", (ctx) => {
    const inv = validInvitation(ctx.params.code);
    if (!inv || inv.kind !== "invite") throw new HttpError(404, "This invitation is no longer valid. Please contact KUHU care if you think this is a mistake.");
    const plan = inv.plan_id ? getPlan(inv.plan_id) : undefined;
    ctx.setCookie("kuhu_invite", inv.code, { maxAgeSec: 60 * 60 * 24 * 30 });
    ctx.html(publicPage(ctx, { title: "Your invitation", noindex: true }, html`
${hero("By invitation", "You're invited to KUHU.", inv.message || "A personal invitation to join a private tier.")}
<section class="section container"><div class="plan-grid single">${plan ? (inv.duration_days
      ? html`<div class="panel"><h2>${plan.label}</h2><p>A complimentary ${inv.duration_days}-day membership.</p><form method="post" action="/invite/${inv.code}/redeem">${csrf(ctx)}<button class="btn primary" type="submit">${ctx.user ? "Accept invitation" : "Enter KUHU to accept"}</button></form></div>`
      : planCard(plan, { cta: "Accept invitation" })) : ""}</div></section>`));
  });

  r.get("/gift/:code", (ctx) => {
    const inv = validInvitation(ctx.params.code);
    if (!inv || inv.kind !== "gift") throw new HttpError(404, "This gift code has already been redeemed or has expired.");
    const plan = getPlan(inv.plan_id!)!;
    ctx.html(publicPage(ctx, { title: "A gift for you", noindex: true }, html`
${hero("A gift", `KUHU ${plan.label}, for you.`, inv.message ? `“${inv.message}”` : `${inv.duration_days} days of KUHU ${plan.label}.`)}
<section class="section container"><div class="form-shell"><p>Redeeming starts a ${inv.duration_days}-day ${plan.label} membership on your account. No payment details needed.</p>
<form method="post" action="/gift/${inv.code}/redeem" class="form-actions">${csrf(ctx)}<button class="btn primary" type="submit">${ctx.user ? "Redeem my gift" : "Enter KUHU to redeem"}</button></form></div></section>`));
  });

  r.get("/faq", (ctx) => {
    const faq = getSite("faq", isPreview(ctx));
    ctx.html(publicPage(ctx, { title: "FAQs", page: "faq" }, html`${hero("FAQs", "Questions, answered gently.")}
<section class="section container"><div class="faq-list">${faq.map((f) => html`<details class="panel faq-item" data-reveal><summary>${f.q}</summary><p>${f.a}</p></details>`)}</div>
<p class="section-note">Still wondering? <a href="/contact">Write to us</a>.</p></section>`));
  });

  const ticketForm = (ctx: Context, opts: { action: string; kind: string; fields: unknown; submit: string }) => html`<form class="form-shell" method="post" action="${opts.action}">${csrf(ctx)}
    <div class="hp" aria-hidden="true"><label>Website <input name="website" tabindex="-1" autocomplete="off"></label></div>
    <div class="form-grid">
      ${field({ label: "Name", name: "name", required: true, autocomplete: "name", value: ctx.user?.displayName ?? "" })}
      ${field({ label: "Email", name: "email", type: "email", required: true, autocomplete: "email", value: ctx.user?.email ?? "" })}
      ${opts.fields}
    </div>
    <div class="form-actions"><button class="btn primary" type="submit">${opts.submit}</button></div>
  </form>`;

  const submitTicket = (kind: "contact" | "consultation" | "career", subject: (ctx: Context) => string, meta: (ctx: Context) => Record<string, string>, back: string) => (ctx: Context) => {
    if (ctx.str("website")) return ctx.redirect(back); // honeypot
    if (!hit(`ticket:${ctx.ip}`, 6, 3_600_000).ok) throw new HttpError(429, "You've sent several requests recently. Please try again later.");
    const email = ctx.str("email", 200), name = ctx.str("name", 120), body = ctx.str("message", 5000);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name || !body) { ctx.setFlash("Please complete your name, email and message.", "error"); return ctx.redirect(back); }
    const t = createTicket({ kind, userId: ctx.user?.id, email, name, subject: subject(ctx), body, meta: meta(ctx) });
    ctx.setFlash(`Thank you — your reference is ${t.number}. We'll reply by email.`);
    ctx.redirect(back);
  };

  r.get("/contact", (ctx) => ctx.html(publicPage(ctx, { title: "Contact", page: "contact" }, html`${hero("Contact", "We'd love to hear from you.", "Membership questions, partnerships, press or just hello — a person will reply.")}
<section class="section container">${ticketForm(ctx, { action: "/contact", kind: "contact", submit: "Send message", fields: html`
  ${field({ label: "Topic", name: "topic", type: "select", options: ["Membership", "Partnerships", "Press", "Privacy request", "Something else"] })}
  ${field({ label: "Phone (optional)", name: "phone", autocomplete: "tel" })}
  ${field({ label: "Message", name: "message", type: "textarea", required: true, full: true, maxlength: 5000 })}` })}</section>`)));
  r.post("/contact", submitTicket("contact", (ctx) => `${ctx.str("topic", 60) || "General"} enquiry`, (ctx) => ({ topic: ctx.str("topic", 60), phone: ctx.str("phone", 30) }), "/contact"));

  r.get("/consultations", (ctx) => {
    const topic = ctx.query.get("topic") ?? "";
    const focus = ["Well-being", "Community", "Creative practice", "Yoga & movement", "Menopause support", "General"];
    ctx.html(publicPage(ctx, { title: "Consultations", page: "consultations" }, html`${hero("Consultations", "Begin with a thoughtful conversation.", "Share what you'd like support with. A KUHU host will reply personally to arrange a time.")}
<section class="section container">${ticketForm(ctx, { action: "/consultations", kind: "consultation", submit: "Send request", fields: html`
  ${field({ label: "Phone", name: "phone", required: true, autocomplete: "tel" })}
  ${field({ label: "Focus", name: "focus", type: "select", required: true, value: focus.find((f) => f.toLowerCase() === topic.toLowerCase()) ?? "", options: [["", "Choose a focus"], ...focus.map((f) => [f, f] as [string, string])] })}
  ${field({ label: "Preferred date", name: "preferredDate", type: "date", required: true, min: clock.iso().slice(0, 10) })}
  ${field({ label: "Preferred format", name: "mode", type: "select", required: true, options: [["", "Choose one"], ["Phone", "Phone"], ["Video", "Video"], ["In person", "In person"]] })}
  ${field({ label: "What would you like to explore?", name: "message", type: "textarea", required: true, full: true, value: topic && !focus.some((f) => f.toLowerCase() === topic.toLowerCase()) ? `I'd like to ask about ${topic}.` : "", hint: "Please don't include urgent or highly sensitive medical information. KUHU is not an emergency service." })}` })}</section>`));
  });
  r.post("/consultations", submitTicket("consultation", (ctx) => `Consultation: ${ctx.str("focus", 60) || "General"}`, (ctx) => ({ phone: ctx.str("phone", 30), focus: ctx.str("focus", 60), preferredDate: ctx.str("preferredDate", 20), mode: ctx.str("mode", 20) }), "/consultations"));

  r.get("/careers", (ctx) => {
    const roles = [["Community · Flexible", "Community Host", "Facilitate small circles with warmth, clarity and thoughtful boundaries."], ["Content · Part-time", "Editorial & Audio Assistant", "Support the KUHU journal and podcast production with care for tone and detail."], ["Operations · Full-time", "Member Concierge", "Craft experiences and reservations for Privé and Signature members."]];
    ctx.html(publicPage(ctx, { title: "Careers", page: "careers" }, html`${hero("Careers", "Help build spaces people can exhale inside.")}
<section class="section container"><div class="cards-grid">${roles.map(([meta, title, body]) => card({ symbol: "◇", title, meta: [meta], body, actions: html`<a class="btn small" href="/careers?role=${encodeURIComponent(title)}#apply">Apply</a>` }))}</div></section>
<section class="section container" id="apply"><h2 class="section-title">Application</h2>${ticketForm(ctx, { action: "/careers", kind: "career", submit: "Send application", fields: html`
  ${field({ label: "Role", name: "role", type: "select", required: true, value: ctx.query.get("role") ?? "", options: [["", "Choose a role"], ...roles.map(([, t]) => [t, t] as [string, string]), ["General interest", "General interest"]] })}
  ${field({ label: "Portfolio or LinkedIn (optional)", name: "link", type: "url" })}
  ${field({ label: "A short note", name: "message", type: "textarea", required: true, full: true })}` })}</section>`));
  });
  r.post("/careers", submitTicket("career", (ctx) => `Application: ${ctx.str("role", 80) || "General"}`, (ctx) => ({ role: ctx.str("role", 80), link: ctx.str("link", 300) }), "/careers"));

  const legal = (path: string, title: string, lead: string, body: string) => r.get(path, (ctx) => ctx.html(publicPage(ctx, { title, page: path.slice(1) }, html`${hero("Legal", title, lead)}<section class="section container"><div class="article-body prose">${raw(renderMarkdown(body))}</div></section>`)));
  legal("/privacy", "Privacy Policy", "How KUHU collects, uses and protects your information.", `> This policy must be reviewed by qualified counsel for the Digital Personal Data Protection Act, 2023 and other applicable law before public launch.

## What we collect
- **Account:** email, display name, password (stored only as a salted hash), and optional profile details you choose to add (city, interests, biography).
- **Membership & payments:** plan, billing status, invoices and payment references. Card, UPI and bank details are handled by our payment partner — KUHU never sees or stores them.
- **Community:** posts, messages, reactions, reports and moderation decisions.
- **Consent records:** what you agreed to and when (terms, privacy, newsletter, directory visibility).

## Why we use it
To provide your membership and its benefits, keep the community safe, send service messages (receipts, renewals, security), and — only with your consent — send newsletters.

## Your choices and rights
- Download a copy of your data at any time from **My KUHU → Account → Privacy**.
- Request deletion from the same page. We erase personal data and community content, retaining only invoices and ledger records the law requires us to keep, in de-identified form.
- Control directory visibility, direct-message preferences and newsletter consent from your account.

## Retention
Account data is kept while your account is open and for a limited period afterwards as set in our data retention policy. Financial records are kept as required by tax law.

## Sensitive information
Please don't share urgent or highly sensitive medical information in community spaces or general forms. KUHU is not an emergency or medical service.

## Contact
Write to us from the [contact page](/contact) and choose "Privacy request".`);
  legal("/terms", "Terms of Use", "The agreement between you and KUHU.", `> Draft terms — to be reviewed by qualified counsel before public launch.

## Membership
Memberships renew automatically at the end of each billing period unless canceled. You can cancel any time from **My KUHU → Membership**; you keep access through the period already paid for and won't be charged again. Plan changes: upgrades take effect immediately with credit for unused time; downgrades take effect at the end of the current period.

## Payments
Prices are shown in Indian Rupees and include GST unless stated. Payments are processed by our payment partner. Benefits activate only after the payment is confirmed. Refunds are handled according to our refund policy and applicable consumer law.

## Community conduct
Harassment, discrimination, threats, impersonation, spam and misuse of another person's information are not permitted. Moderators may warn, mute, suspend or remove members. Every decision can be appealed.

## Not medical or emergency care
KUHU content and community features are not a substitute for qualified medical care, diagnosis or emergency services.

## Changes
If we change membership benefits that affect paying members, we will tell you in advance with a clear effective date.`);
  legal("/community-guidelines", "Community Guidelines", "How we hold KUHU spaces together.", `## The house rules
1. **Listen generously.** Assume good intent; ask before advising.
2. **Keep confidences.** What's shared in circles and rooms stays there.
3. **Be kind, be specific.** Disagree with ideas, never with people's dignity.
4. **No selling or spam.** Partner offers live in the marketplace, clearly labelled.
5. **Protect privacy.** Don't share other people's contact details or images without consent.

## How moderation works
KUHU uses trained human moderators, member reports and keyword rules. Filters can't understand context perfectly — misspellings, images and coded language still need people — so automated decisions can always be appealed.

## Sanctions
Depending on severity: a warning, a temporary mute, a suspension from community spaces, or removal from KUHU. Sanctions apply to your account on every device.

## Appeals
If a message was blocked or you received a sanction, open **My KUHU → Appeals**. A different moderator will review it.`);

  r.get("/events", (ctx) => {
    const kind = ctx.query.get("kind") ?? "";
    const events = upcomingEvents({ publicOnly: true, kind: kind && kind in KIND_LABEL ? kind : undefined });
    ctx.html(publicPage(ctx, { title: "Events", page: "events", description: "Gatherings, classes, salons and retreats at KUHU." }, html`
${hero("Events", "Gatherings worth leaving the house for.", "Members reserve places from their calendar. Some experiences are reserved for particular tiers.")}
<section class="section container">
  <div class="filter-row">${["", ...Object.keys(KIND_LABEL)].map((k) => html`<a class="filter-chip ${kind === k ? "active" : ""}" href="/events${k ? `?kind=${k}` : ""}">${k ? KIND_LABEL[k as keyof typeof KIND_LABEL] : "All"}</a>`)}</div>
  ${events.length ? html`<div class="cards-grid spaced">${events.map((e) => eventCard(e, Boolean(ent(ctx).membership)))}</div>` : emptyState("No upcoming events here yet — check back soon.")}
</section>`));
  });

  r.get("/events/:slug", (ctx) => {
    const e = getEventBySlug(ctx.params.slug);
    if (!e || e.status !== "published" || !e.public_teaser) throw new HttpError(404, "This event isn't available.");
    const plans = eventPlanIds(e.id).map((id) => getPlan(id)?.label).filter(Boolean);
    const isMember = Boolean(ent(ctx).membership);
    ctx.html(publicPage(ctx, { title: e.title, page: "events", description: e.summary }, html`
${hero(KIND_LABEL[e.kind], e.title, e.summary)}
<section class="section container"><div class="split">
  <div class="panel" data-reveal><div class="article-body prose">${raw(renderMarkdown(e.description))}</div></div>
  <aside class="panel" data-reveal><h2>Details</h2><ul class="detail-list">
    <li><span>When</span>${fmtLongDateTime(e.starts_at)} – ${fmtTime(e.ends_at)}</li>
    <li><span>Where</span>${e.mode === "online" ? "Online — link shared with confirmed members" : e.city || "Shared with confirmed members"}</li>
    <li><span>Host</span>${e.host_name}</li>
    ${e.price ? html`<li><span>Contribution</span>${money(e.price)} payable at the event</li>` : html`<li><span>Contribution</span>Included with membership</li>`}
    ${plans.length ? html`<li><span>Open to</span>${plans.join(", ")} members</li>` : html`<li><span>Open to</span>All members with event bookings</li>`}
  </ul>
  <div class="card-actions">${isMember ? html`<a class="btn primary" href="/calendar/${e.slug}">Reserve in My KUHU</a>` : html`<a class="btn primary" href="/membership">Explore Membership</a><a class="btn" href="/enter?next=/calendar/${e.slug}">Enter KUHU</a>`}</div></aside>
</div></section>`));
  });

  r.get("/journal", (ctx) => {
    const category = ctx.query.get("category") ?? "";
    const items = listPublished({ category: CATEGORIES.includes(category) ? category : undefined });
    ctx.html(publicPage(ctx, { title: "Journal", page: "journal", description: "KUHU reflections on rest, transitions, boundaries and everyday attention." }, html`
${hero("Journal", "Notes for living with more room.", "KUHU reflections on rest, transitions, boundaries and everyday attention.")}
<section class="section container">
  <div class="filter-row">${["", ...CATEGORIES].map((c) => html`<a class="filter-chip ${category === c ? "active" : ""}" href="/journal${c ? `?category=${encodeURIComponent(c)}` : ""}">${c || "All"}</a>`)}</div>
  ${items.length ? html`<div class="cards-grid spaced">${items.map((a) => articleCard(a, ctx))}</div>` : emptyState("Nothing in this section yet.")}
</section>
<section class="cta-section container"><h2 class="section-title">Receive new KUHU notes</h2><p>Occasional letters from the journal. Unsubscribe any time.</p>
<form method="post" action="/newsletter" class="newsletter-row centered" data-newsletter-form>${csrf(ctx)}<label class="sr-only" for="journal-email">Email</label><input id="journal-email" type="email" name="email" placeholder="you@example.com" class="input" required><button class="btn" type="submit">Join the journal list</button></form></section>`));
  });

  r.get("/journal/:slug", (ctx) => {
    const a = getArticleBySlug(ctx.params.slug);
    if (!a) throw new HttpError(404, "This piece could not be found.");
    const d = articleAccess(a, ctx.user, ent(ctx));
    if (!d.allowed && !d.teaser) throw new HttpError(404, "This piece could not be found.");
    if (d.allowed && a.status === "published") incrementViews(a.id);
    ctx.html(publicPage(ctx, { title: a.seo_title || a.title, page: "journal", description: a.seo_description || a.excerpt, noindex: Boolean(a.noindex) || a.visibility !== "public", canonical: `${runtime.baseUrl}/journal/${a.slug}` }, html`
${hero(a.category, a.title, html`${a.author_name} · ${fmtDate(a.published_at ?? a.updated_at)}${a.status !== "published" ? html` · <strong>${a.status.replace("_", " ")} (staff preview)</strong>` : ""}`)}
<section class="section container"><article class="article-body prose">
  ${d.allowed ? raw(renderMarkdown(a.body)) : html`<p class="lead">${a.excerpt}</p><div class="locked-panel panel"><h2>Continue reading with KUHU</h2><p>${d.reason}</p><div class="card-actions"><a class="btn primary" href="/membership">Explore Membership</a>${ctx.user ? "" : html`<a class="btn" href="/enter?next=/journal/${a.slug}">Enter KUHU</a>`}</div></div>`}
</article></section>`));
  });

  r.get("/shop", (ctx) => {
    const e = ent(ctx);
    const products = listProducts({ includeMembersOnly: true });
    ctx.html(publicPage(ctx, { title: "Shop", page: "shop", description: "Objects, practices and experiences from KUHU and partner studios." }, html`
${hero("Shop", "Objects for slower days.", "A small, considered collection from KUHU and our partner studios. Some pieces are reserved for members.", e.membership ? html`<a class="btn" href="/marketplace">Open the members' marketplace</a>` : null)}
<section class="section container"><div class="cards-grid">${products.map((p) => card({
      image: cardImage(p.image_media_id, p.name), symbol: p.symbol, title: p.name, href: `/shop/${p.slug}`, locked: Boolean(p.members_only) && !canPurchase(p, e),
      meta: [p.category, p.min_price !== null ? `from ${money(p.min_price)}` : "", ...(p.members_only ? ["Members"] : [])], body: p.description,
      actions: html`<a class="btn small" href="/shop/${p.slug}">View</a>`,
    }))}</div></section>`));
  });

  r.get("/shop/:slug", (ctx) => {
    const p = getProductBySlug(ctx.params.slug);
    if (!p || p.status !== "active") throw new HttpError(404, "This item isn't available.");
    const variants = productVariants(p.id);
    const buyable = canPurchase(p, ent(ctx));
    ctx.html(publicPage(ctx, { title: p.name, page: "shop", description: p.description }, html`
${hero(p.category, p.name, p.description)}
<section class="section container"><div class="split">
  <div class="panel product-visual" data-reveal>${mediaUrlById(p.image_media_id) ? html`<img src="${mediaUrlById(p.image_media_id)}" alt="${p.name}" class="product-image">` : html`<span class="card-symbol big" aria-hidden="true">${p.symbol}</span>`}</div>
  <div class="panel" data-reveal>
    <h2>${variants.length ? money(Math.min(...variants.map((v) => v.price))) : ""}</h2>
    <p>${p.type === "digital" ? "Digital download — available immediately after payment." : p.type === "experience" ? "An experience — we'll contact you to schedule." : "Ships across India. Prices include GST."}</p>
    ${!buyable ? html`<div class="notice">Reserved for members with marketplace access. <a href="/membership">Explore Membership</a></div>` : ctx.user ? html`
    <form method="post" action="/cart/add" class="form-grid">${csrf(ctx)}
      ${field({ label: "Option", name: "variant", type: "select", required: true, options: variants.map((v) => [v.id, `${v.name} — ${money(v.price)}${v.stock !== null && v.stock <= 0 ? " (sold out)" : v.stock !== null && v.stock <= 3 ? ` (only ${v.stock} left)` : ""}`] as [string, string]) })}
      ${field({ label: "Quantity", name: "qty", type: "number", value: 1, min: 1, max: 10 })}
      <div class="form-actions full"><button class="btn primary" type="submit">Add to bag</button></div>
    </form>` : html`<div class="card-actions"><a class="btn primary" href="/enter?next=/shop/${p.slug}">Enter KUHU to purchase</a></div>`}
  </div>
</div></section>`));
  });

  r.get("/p/:slug", (ctx) => {
    const page = getPageBySlug(ctx.params.slug);
    const preview = isPreview(ctx);
    if (!page || (page.status !== "published" && !preview)) throw new HttpError(404, "This page could not be found.");
    const body = preview && page.draft_body ? page.draft_body : page.body;
    ctx.html(publicPage(ctx, { title: page.seo_title || page.title, description: page.seo_description, noindex: Boolean(page.noindex) }, html`
${hero("KUHU", page.title)}<section class="section container"><div class="article-body prose">${raw(renderMarkdown(body))}</div></section>`));
  });

  r.post("/newsletter", (ctx) => {
    const email = ctx.str("email", 200).toLowerCase();
    if (!hit(`nl:${ctx.ip}`, 10, 3_600_000).ok) throw new HttpError(429, "Please try again later.");
    if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      run(`INSERT INTO newsletter_subscribers (id, email, user_id, source, token, consent_at, created_at) VALUES (?, ?, ?, 'website', ?, ?, ?)
           ON CONFLICT(email) DO UPDATE SET unsubscribed_at = NULL, consent_at = excluded.consent_at`, newId("nsl"), email, ctx.user?.id ?? null, randomToken(16), clock.iso(), clock.iso());
      recordConsent(ctx.user?.id ?? null, email, "newsletter", true, "website");
    }
    if (ctx.req.headers.accept?.includes("application/json")) return ctx.json({ ok: true });
    ctx.setFlash("You're on the KUHU journal list.");
    ctx.redirect(String(ctx.req.headers.referer ?? "/").startsWith(runtime.baseUrl) ? String(ctx.req.headers.referer) : "/journal");
  });

  r.get("/newsletter/unsubscribe/:token", (ctx) => {
    const s = one<{ id: string; email: string }>("SELECT id, email FROM newsletter_subscribers WHERE token = ?", ctx.params.token);
    if (s) {
      run("UPDATE newsletter_subscribers SET unsubscribed_at = ? WHERE id = ?", clock.iso(), s.id);
      recordConsent(null, s.email, "newsletter", false, "unsubscribe_link");
    }
    ctx.html(publicPage(ctx, { title: "Unsubscribed", noindex: true }, hero("Newsletter", "You've been unsubscribed.", "You won't receive KUHU journal letters any more. Service emails about your membership will still arrive.")));
  });

  r.get("/robots.txt", (ctx) => ctx.text(`User-agent: *\nDisallow: /admin\nDisallow: /home\nDisallow: /account\nDisallow: /api\nSitemap: ${runtime.baseUrl}/sitemap.xml\n`));

  r.get("/sitemap.xml", (ctx) => {
    const urls = ["/", "/story", "/community", "/experiences", "/discover", "/membership", "/events", "/journal", "/shop", "/faq", "/contact", "/consultations", "/careers", "/privacy", "/terms", "/community-guidelines"];
    for (const a of all<{ slug: string }>("SELECT slug FROM articles WHERE status = 'published' AND visibility = 'public' AND noindex = 0")) urls.push(`/journal/${a.slug}`);
    for (const e of upcomingEvents({ publicOnly: true })) urls.push(`/events/${e.slug}`);
    for (const p of all<{ slug: string }>("SELECT slug FROM pages WHERE status = 'published' AND noindex = 0")) urls.push(`/p/${p.slug}`);
    for (const p of all<{ slug: string }>("SELECT slug FROM products WHERE status = 'active' AND members_only = 0")) urls.push(`/shop/${p.slug}`);
    ctx.text(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${runtime.baseUrl}${u}</loc></url>`).join("")}</urlset>`, 200, "application/xml; charset=utf-8");
  });

}
