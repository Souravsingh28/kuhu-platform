import { config, runtime, siteUrl } from "../config.ts";
import type { Context } from "../lib/http.ts";
import { html, raw, type SafeHtml } from "../lib/html.ts";

/** Inline stroke icons (24×24) for the ERP navigation. */
const ICONS: Record<string, string> = {
  overview: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  site: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  plans: '<path d="M12 3 2 8l10 5 10-5-10-5z"/><path d="m2 13 10 5 10-5"/>',
  members: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.2a5.5 5.5 0 0 1 3.5 5.8"/>',
  community: '<path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.4L3 20.5l1.6-5A8.5 8.5 0 1 1 21 11.5z"/>',
  moderation: '<path d="M12 3 4 6v6c0 5 3.4 8 8 9 4.6-1 8-4 8-9V6l-8-3z"/><path d="m9 12 2 2 4-4"/>',
  engagement: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 8-3 8h18s-3-1-3-8"/><path d="M13.7 20a2 2 0 0 1-3.4 0"/>',
  support: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="m5.6 5.6 3.6 3.6M14.8 14.8l3.6 3.6M18.4 5.6l-3.6 3.6M9.2 14.8l-3.6 3.6"/>',
  content: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/>',
  media: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
  events: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  commerce: '<path d="M6 7h12l1 14H5L6 7z"/><path d="M9 7a3 3 0 0 1 6 0"/>',
  finance: '<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 6-6"/>',
  hr: '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18"/>',
  settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  audit: '<path d="M9 6h12M9 12h12M9 18h12"/><path d="m3 6 1 1 2-2M3 12l1 1 2-2M3 18l1 1 2-2"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  external: '<path d="M14 3h7v7M10 14 21 3M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M17 6l3 3M15 8l2 2"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
};
export const icon = (name: string, cls = "erp-ico") => raw(`<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ""}</svg>`);

interface NavItem { key: string; label: string; href: string; caps: string[] }
export const ERP_NAV: { group: string; items: NavItem[] }[] = [
  { group: "", items: [{ key: "overview", label: "Dashboard", href: "/admin", caps: ["overview.read"] }] },
  { group: "Membership", items: [
    { key: "plans", label: "Plans & Entitlements", href: "/admin/plans", caps: ["plans.read", "plans.write", "coupons.write"] },
    { key: "members", label: "Members", href: "/admin/members", caps: ["members.read"] },
  ] },
  { group: "Community", items: [
    { key: "community", label: "Rooms & Circles", href: "/admin/community", caps: ["community.write"] },
    { key: "moderation", label: "Moderation", href: "/admin/moderation", caps: ["moderation.review", "keyword_rules.write", "sanctions.write"] },
    { key: "engagement", label: "Engagement", href: "/admin/engagement", caps: ["engagement.send", "newsletter.send"] },
    { key: "support", label: "Support Desk", href: "/admin/support", caps: ["support.read"] },
  ] },
  { group: "Content", items: [
    { key: "site", label: "Website Builder", href: "/admin/site", caps: ["site.write"] },
    { key: "content", label: "Content Studio", href: "/admin/content", caps: ["content.write"] },
    { key: "media", label: "Media Gallery", href: "/admin/content/media", caps: ["media.write", "content.write", "site.write", "events.write", "commerce.write", "community.write", "hr.write"] },
  ] },
  { group: "Operations", items: [
    { key: "events", label: "Events & Sessions", href: "/admin/events", caps: ["events.write", "events.checkin"] },
    { key: "commerce", label: "Commerce", href: "/admin/commerce", caps: ["commerce.write", "partner.own", "orders.fulfill"] },
  ] },
  { group: "Finance", items: [{ key: "finance", label: "Finance & Accounting", href: "/admin/finance", caps: ["finance.read", "refunds.approve", "refunds.request", "accounting.read", "expenses.submit"] }] },
  { group: "People", items: [{ key: "hr", label: "People & HR", href: "/admin/hr", caps: ["hr.read", "hr.write", "leave.approve", "payroll.run"] }] },
  { group: "System", items: [
    { key: "settings", label: "Settings", href: "/admin/settings", caps: ["settings.write", "staff.manage"] },
    { key: "audit", label: "Audit Trail", href: "/admin/audit", caps: ["audit.read"] },
  ] },
];

const FONTS = "https://fonts.googleapis.com/css2?family=Cinzel:wght@500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap";
const theme = (ctx: Context) => (ctx.cookies.kuhu_erp_theme === "dark" ? "dark" : "light");

function erpDocument(ctx: Context, title: string, bodyClass: string, inner: SafeHtml, scripts: string[] = []) {
  const flash = ctx.flash ? JSON.stringify(ctx.flash) : "";
  return html`<!DOCTYPE html>
<html lang="en" data-theme="${theme(ctx)}" class="${ctx.cookies.kuhu_erp_nav === "collapsed" ? "erp-collapsed" : ""}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <meta name="theme-color" content="#0c1828">
  <meta name="csrf-token" content="${ctx.csrfToken}">
  <meta name="app-base" content="${runtime.erpPathPrefix}">
  <title>${title} · KUHU ERP</title>
  <link rel="icon" href="/static/images/logo.png">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="${FONTS}" rel="stylesheet">
  <link rel="stylesheet" href="/static/erp.css">
</head>
<body class="erp ${bodyClass}" ${flash ? html`data-flash="${flash}"` : ""}>
<a class="skip-link" href="#main">Skip to content</a>
${inner}
<script src="/static/erp.js" defer></script>
${scripts.map((s) => html`<script src="/static/${s}" defer></script>`)}
</body>
</html>`;
}

const initials = (name: string) => name.replace(/\(.*?\)/g, "").trim().split(/\s+/).map((p) => p[0]).slice(0, 2).join("").toUpperCase();

export function erpPage(ctx: Context, opts: { title: string; active: string; scripts?: string[] }, main: SafeHtml) {
  const u = ctx.user!;
  const groups = ERP_NAV.map((g) => ({ ...g, items: g.items.filter((i) => i.caps.some((c) => u.caps.has(c))) })).filter((g) => g.items.length);
  const current = ERP_NAV.flatMap((g) => g.items.map((i) => ({ ...i, group: g.group }))).find((i) => i.key === opts.active);
  const sandbox = config.paymentProvider === "mock" || !config.isProd;
  return erpDocument(ctx, opts.title, "erp-app", html`
<div class="erp-shell" data-erp-shell>
  <aside class="erp-sidebar" id="erp-sidebar" aria-label="ERP navigation">
    <a class="erp-brand" href="/admin" aria-label="KUHU ERP home"><img src="/static/images/logo.png" alt="KUHU" width="72" height="72"></a>
    <nav class="erp-nav">
      ${groups.map((g) => html`<div class="erp-nav-group">${g.group ? html`<p class="erp-nav-label">${g.group}</p>` : ""}<ul>
        ${g.items.map((i) => html`<li><a href="${i.href}" class="${opts.active === i.key ? "active" : ""}" ${opts.active === i.key ? raw('aria-current="page"') : ""} title="${i.label}">${icon(i.key)}<span>${i.label}</span></a></li>`)}
      </ul></div>`)}
    </nav>
    <div class="erp-sidebar-foot">
      <a href="${siteUrl("/")}" target="_blank" rel="noopener">${icon("external")}<span>Open website</span></a>
      <span class="erp-version">KUHU ERP · v1.0</span>
    </div>
  </aside>
  <div class="erp-main">
    <header class="erp-topbar">
      <button class="erp-icon-btn" type="button" data-sidebar-toggle aria-controls="erp-sidebar" aria-label="Toggle navigation">${icon("menu")}</button>
      <nav class="erp-breadcrumb" aria-label="Breadcrumb"><a href="/admin">ERP</a>${current?.group ? html`${icon("chevron", "erp-crumb-sep")}<span>${current.group}</span>` : ""}${icon("chevron", "erp-crumb-sep")}<strong>${current?.label ?? opts.title}</strong></nav>
      ${u.caps.has("members.read") ? html`<form class="erp-search" action="/admin/members" method="get" role="search">${icon("search")}<label class="sr-only" for="erp-q">Search members</label><input id="erp-q" name="q" placeholder="Search members, emails, IDs" autocomplete="off" data-search><kbd>/</kbd></form>` : html`<span class="erp-spacer"></span>`}
      <div class="erp-topbar-actions">
        ${sandbox ? html`<span class="erp-env" title="Payments run through the sandbox gateway">Sandbox</span>` : html`<span class="erp-env live">Live</span>`}
        <button class="erp-icon-btn" type="button" data-theme-toggle aria-label="Switch light or dark theme">${icon("moon", "erp-ico theme-dark")}${icon("sun", "erp-ico theme-light")}</button>
        <details class="erp-user">
          <summary aria-label="Account menu"><span class="erp-avatar">${u.photo ? html`<img src="${u.photo}" alt="">` : initials(u.displayName)}</span><span class="erp-user-text"><strong>${u.displayName}</strong><small>${u.roles.map((r) => r.replace(/_/g, " ")).join(", ")}</small></span></summary>
          <div class="erp-menu" role="menu">
            <p class="erp-menu-head"><strong>${u.displayName}</strong><small>${u.email}</small></p>
            <a href="/admin/hr/me" role="menuitem">${icon("user")}My HR</a>
            <a href="/security" role="menuitem">${icon("key")}Sign-in & security</a>
            <a href="${siteUrl("/")}" target="_blank" rel="noopener" role="menuitem">${icon("external")}Open website</a>
            <form method="post" action="/logout"><input type="hidden" name="_csrf" value="${ctx.csrfToken}"><button type="submit" role="menuitem">${icon("logout")}Sign out</button></form>
          </div>
        </details>
      </div>
    </header>
    <main id="main" class="erp-content">
      ${ctx.flash ? html`<div class="erp-alert erp-alert-${ctx.flash.type}" role="status">${ctx.flash.message}</div>` : ""}
      ${main}
    </main>
  </div>
  <div class="erp-backdrop" data-sidebar-close></div>
</div>`, ["admin.js", ...(opts.scripts ?? [])]);
}

/** Split-screen card used for sign-in, MFA and access errors. */
export function erpAuthPage(ctx: Context, title: string, body: SafeHtml) {
  return erpDocument(ctx, title, "erp-auth", html`
<main id="main" class="erp-auth-shell">
  <section class="erp-auth-brand" aria-hidden="true">
    <div class="erp-auth-brand-inner">
      <img class="erp-auth-logo" src="/static/images/logo.png" alt="" width="150" height="150">
      <ul class="erp-auth-points"><li>Membership, billing & accounting</li><li>Community, content & events</li><li>People, payroll & permissions</li></ul>
    </div>
    <p class="erp-auth-foot">Authorised staff only · every action is recorded in the audit trail</p>
  </section>
  <section class="erp-auth-panel">
    <div class="erp-auth-card">
      ${ctx.flash ? html`<div class="erp-alert erp-alert-${ctx.flash.type}" role="status">${ctx.flash.message}</div>` : ""}
      ${body}
    </div>
  </section>
</main>`);
}

export function erpBareDocument(ctx: Context, title: string, body: SafeHtml) {
  return erpDocument(ctx, title, "erp-doc", html`<main id="main">${body}</main>`);
}

export function erpErrorPage(ctx: Context, status: number, message: string) {
  const titles: Record<number, string> = { 401: "Sign in required", 403: "Access restricted", 404: "Page not found", 405: "Not allowed", 413: "File too large", 429: "Too many requests", 500: "Something went wrong" };
  const card = html`<div class="erp-empty-hero"><span class="erp-code">${status}</span><h1>${titles[status] ?? "Error"}</h1><p>${message}</p><div class="erp-actions"><a class="btn primary" href="/admin">Back to dashboard</a>${ctx.user ? "" : html`<a class="btn" href="/login">Sign in</a>`}</div></div>`;
  return ctx.user?.isStaff ? erpPage(ctx, { title: titles[status] ?? "Error", active: "" }, card) : erpAuthPage(ctx, titles[status] ?? "Error", card);
}
