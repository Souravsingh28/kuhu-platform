import { all } from "../db/index.ts";
import type { Context } from "../lib/http.ts";
import { html, raw, type SafeHtml } from "../lib/html.ts";
import { hasAnyAccess, type Entitlements } from "../domain/entitlements.ts";
import { unreadCount } from "../domain/notify.ts";
import { getSite } from "../domain/site.ts";
import { cartCount } from "../domain/commerce.ts";
import { avatar } from "./ui.ts";
import { erpUrl } from "../config.ts";
import { sitePreviewActive } from "../routes/preview.ts";

export interface PageOpts {
  title: string;
  description?: string;
  page?: string;
  canonical?: string;
  noindex?: boolean;
  scripts?: string[];
  bodyClass?: string;
  preview?: boolean;
}

const FONTS = "https://fonts.googleapis.com/css2?family=Cinzel:wght@400;500;600&family=Plus+Jakarta+Sans:wght@300;400;500;600&display=swap";

/** Draft website content is shown only with ?preview=1 and a valid preview pass issued from the ERP. */
export const isPreview = (ctx: Context) => ctx.query.get("preview") === "1" && (sitePreviewActive(ctx.cookies.kuhu_site_preview) || Boolean(ctx.user?.caps.has("site.write")));

function documentShell(ctx: Context, opts: PageOpts, inner: SafeHtml) {
  const seo = getSite("seo", isPreview(ctx));
  const title = opts.title ? `${opts.title} — KUHU` : seo.title;
  const flash = ctx.flash ? JSON.stringify(ctx.flash) : "";
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="theme-color" content="#0c1828">
  <title>${title}</title>
  <meta name="description" content="${opts.description ?? seo.description}">
  ${opts.noindex ? raw('<meta name="robots" content="noindex, nofollow">') : ""}
  ${opts.canonical ? html`<link rel="canonical" href="${opts.canonical}">` : ""}
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${opts.description ?? seo.description}">
  <meta property="og:type" content="website">
  <meta property="og:image" content="/static/images/logo.png">
  <meta name="csrf-token" content="${ctx.csrfToken}">
  <link rel="icon" href="/static/images/logo.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="${FONTS}" rel="stylesheet">
  <link rel="stylesheet" href="/static/styles.css">
  <link rel="stylesheet" href="/static/platform.css">
  <link rel="stylesheet" href="/static/components.css">
  <link rel="stylesheet" href="/static/motion.css">
  <meta name="view-transition" content="same-origin">
</head>
<body data-page="${opts.page ?? ""}" class="${opts.bodyClass ?? ""}" ${flash ? html`data-flash="${flash}"` : ""}>
<a class="skip-link" href="#main">Skip to content</a>
<div class="moonlight-glow" id="glow" aria-hidden="true"><span class="glow-halo"></span><span class="glow-core"></span><span class="glow-tint"></span></div>
${inner}
<script src="/static/app.js" defer></script>
${(opts.scripts ?? []).map((s) => html`<script src="/static/${s}" defer></script>`)}
</body>
</html>`;
}

const flashNotice = (ctx: Context) => (ctx.flash ? html`<div class="container flash-wrap"><div class="notice flash flash-${ctx.flash.type}" role="status">${ctx.flash.message}</div></div>` : "");

// ------------------------------------------------------------------ public site
function publicHeader(ctx: Context, page?: string) {
  const nav = (href: string, key: string, label: string) => html`<li><a href="${href}" data-nav="${key}" class="${page === key ? "active" : ""}" ${page === key ? raw('aria-current="page"') : ""}>${label}</a></li>`;
  const ann = getSite("announcement", isPreview(ctx));
  return html`${ann.enabled ? html`<div class="announcement-bar"><div class="container"><span>${ann.text}</span>${ann.href ? html` <a href="${ann.href}">${ann.linkLabel || "Learn more"} →</a>` : ""}</div></div>` : ""}
<header>
  <div class="container">
    <nav aria-label="Primary navigation">
      <a href="/" class="brand-logo brand-mark" aria-label="KUHU home"><img src="/static/images/logo.png" alt="KUHU" width="88" height="88"></a>
      <button class="menu-button" type="button" aria-expanded="false" aria-controls="primary-nav" aria-label="Open menu"><span></span></button>
      <ul class="nav-links" id="primary-nav">
        ${nav("/community", "community", "Community")}
        ${nav("/events", "events", "Events")}
        ${nav("/journal", "journal", "Journal")}
        ${nav("/story", "story", "Our Story")}
        <li><a href="/membership" class="btn small primary nav-cta" data-nav="membership">Explore Membership</a></li>
        <li>${ctx.user ? html`<a href="/home" data-nav="enter">My KUHU</a>` : html`<a href="/enter" data-nav="enter">Enter KUHU</a>`}</li>
      </ul>
    </nav>
  </div>
</header>`;
}

function publicFooter(ctx: Context) {
  const f = getSite("footer", isPreview(ctx));
  return html`<footer>
  <div class="container">
    <div class="footer-content">
      <div class="footer-left">
        <img class="footer-logo" src="/static/images/logo.png" alt="KUHU" width="120" height="120" loading="lazy">
        <div><p>${f.tagline.split("\n").map((l, i) => html`${i ? raw("<br>") : ""}${l}`)}</p></div>
      </div>
      <div class="footer-links">
        <div class="footer-col"><h5>Sitemap</h5><ul><li><a href="/story">Our Story</a></li><li><a href="/experiences">Experiences</a></li><li><a href="/discover">Discover</a></li><li><a href="/journal">Journal</a></li><li><a href="/shop">Shop</a></li><li><a href="/careers">Careers</a></li></ul></div>
        <div class="footer-col"><h5>Members</h5><ul><li><a href="/membership">Membership</a></li><li><a href="/membership/gift">Gift a membership</a></li><li><a href="/events">Events</a></li><li><a href="/enter">Enter KUHU</a></li><li><a href="/faq">FAQs</a></li></ul></div>
        <div class="footer-col"><h5>Legal</h5><ul><li><a href="/privacy">Privacy Policy</a></li><li><a href="/terms">Terms of Use</a></li><li><a href="/community-guidelines">Community Guidelines</a></li><li><a href="/contact">Contact</a></li></ul></div>
      </div>
    </div>
    <form class="footer-newsletter" method="post" action="/newsletter" data-newsletter-form>
      <input type="hidden" name="_csrf" value="${ctx.csrfToken}">
      <label for="nl-email">The KUHU journal, in your inbox</label>
      <div class="newsletter-row"><input id="nl-email" type="email" name="email" placeholder="you@example.com" autocomplete="email" required><button class="btn small" type="submit">Subscribe</button></div>
      <span class="hint">Occasional letters. Unsubscribe any time.</span>
    </form>
    <div class="footer-bottom"><span>${f.copyright}</span><span>${f.note}</span></div>
  </div>
</footer>`;
}

export function publicPage(ctx: Context, opts: PageOpts, main: SafeHtml) {
  const preview = isPreview(ctx);
  return documentShell(ctx, { ...opts, bodyClass: `public ${opts.bodyClass ?? ""}` }, html`<div class="content-wrapper">
<div class="aurora" aria-hidden="true"><span></span><span></span><span></span></div>
${preview ? html`<div class="preview-bar">Previewing unpublished website changes · <a href="${erpUrl("/admin/site")}">Back to Website Builder</a> · <a href="/preview/exit">Exit preview</a></div>` : ""}
${publicHeader(ctx, opts.page)}
<main id="main">${flashNotice(ctx)}${main}</main>
${publicFooter(ctx)}
</div>`);
}

// ------------------------------------------------------------------ member area
const ALWAYS_NAV = [{ key: "home", label: "Home", path: "/home", symbol: "○" }];
const FEATURE_SYMBOLS: Record<string, string> = { feed: "◇", chat: "△", circles: "○", events: "✧", journal: "☾", marketplace: "◇", directory: "○", concierge: "✦", salons: "☾", lounges: "✦", passport: "❦" };

export function memberNav(ent: Entitlements) {
  const features = all<{ key: string; label: string; member_path: string | null }>("SELECT key, label, member_path FROM features WHERE member_path IS NOT NULL ORDER BY sort_order");
  return [
    ...ALWAYS_NAV,
    ...features.filter((f) => hasAnyAccess(ent, f.key) && f.key !== "salons").map((f) => ({ key: f.key, label: f.label.replace("Member chat rooms", "Rooms").replace("Events & bookings", "Calendar").replace("Members' journal", "Library"), path: f.member_path!, symbol: FEATURE_SYMBOLS[f.key] ?? "○" })),
  ];
}

export function memberPage(ctx: Context, ent: Entitlements, opts: PageOpts & { active?: string }, main: SafeHtml) {
  const user = ctx.user!;
  const nav = memberNav(ent);
  const unread = ent.preview ? 0 : unreadCount(user.id);
  const bag = ent.preview ? 0 : cartCount(user.id);
  return documentShell(ctx, { ...opts, noindex: true, bodyClass: `member ${opts.bodyClass ?? ""}` }, html`<div class="content-wrapper app">
${ent.preview ? html`<div class="preview-bar">Read-only preview as <strong>${ent.membership?.planLabel}</strong> · <a href="/preview/exit?to=erp">Exit preview</a></div>` : ""}
<header class="app-header">
  <div class="app-header-inner">
    <a href="/home" class="brand-logo brand-mark" aria-label="My KUHU home"><img src="/static/images/logo.png" alt="KUHU" width="64" height="64"></a>
    <div class="app-header-actions">
      ${ent.membership ? html`<a class="tier-chip" href="/account/membership" title="Your membership">${ent.membership.planLabel}</a>` : html`<a class="btn small primary" href="/membership">Explore Membership</a>`}
      ${bag ? html`<a class="icon-link" href="/cart" aria-label="Bag, ${bag} items">Bag <span class="badge">${bag}</span></a>` : ""}
      <a class="icon-link" href="/notifications" aria-label="Notifications${unread ? `, ${unread} unread` : ""}">Notifications ${unread ? html`<span class="badge" data-unread>${unread}</span>` : html`<span class="badge" data-unread hidden>0</span>`}</a>
      <a class="account-link" href="/account">${avatar(user.avatar, user.displayName, "sm", user.photo)}<span>${user.displayName}</span></a>
    </div>
  </div>
</header>
<div class="app-shell">
  <nav class="app-sidebar" aria-label="Member navigation">
    <ul>
      ${nav.map((n) => html`<li><a href="${n.path}" class="${opts.active === n.key ? "active" : ""}" ${opts.active === n.key ? raw('aria-current="page"') : ""}><span class="nav-symbol" aria-hidden="true">${n.symbol}</span>${n.label}</a></li>`)}
    </ul>
    <ul class="sidebar-secondary">
      <li><a href="/account" class="${opts.active === "account" ? "active" : ""}"><span class="nav-symbol" aria-hidden="true">◇</span>Account</a></li>
      <li><a href="/account/membership" class="${opts.active === "membership" ? "active" : ""}"><span class="nav-symbol" aria-hidden="true">✧</span>Membership</a></li>
      <li><a href="/">Public site</a></li>
      <li><form method="post" action="/logout"><input type="hidden" name="_csrf" value="${ctx.csrfToken}"><button type="submit" class="link-button">Leave KUHU</button></form></li>
    </ul>
  </nav>
  <main id="main" class="app-main">${flashNotice(ctx)}${main}</main>
</div>
</div>`);
}

/** Minimal shell for the simulated third-party payment page. */
export function bareDocument(ctx: Context, title: string, body: SafeHtml, bodyClass = "") {
  return documentShell(ctx, { title, noindex: true, bodyClass }, html`<main id="main">${body}</main>`);
}
