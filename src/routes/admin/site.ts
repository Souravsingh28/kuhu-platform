import { all, insert, run, update } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDateTime, slugify } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html, type SafeHtml } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { discardSiteDraft, getPage, getSite, listPages, publishSite, saveSiteDraft, SITE_DEFAULTS, SITE_KEYS, siteDraftState, type SiteKey } from "../../domain/site.ts";
import { checkbox, csrf, field, pill, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { siteUrl } from "../../config.ts";
import { issuePreview } from "../../domain/preview.ts";

/** Link that opens the member site showing unpublished drafts (signed, 30-minute pass). */
const previewLink = (ctx: Context, to: string) => siteUrl(`/preview/${issuePreview("site", ctx.user!.id)}?to=${encodeURIComponent(to)}`);
import { adminView, attempt } from "./kit.ts";

const LABELS: Record<SiteKey, [string, string]> = {
  announcement: ["Announcement banner", "A thin bar above the navigation."],
  hero: ["Home hero", "Badge, headline, introduction and buttons."],
  home_sections: ["Home sections", "Choose which sections appear on the home page."],
  cta: ["Closing call-to-action", "The final invitation on the home page."],
  testimonials: ["Testimonials", "Member quotes on the home page."],
  faq: ["FAQs", "Questions and answers on /faq."],
  story: ["Our Story", "The /story page."],
  footer: ["Footer", "Tagline and copyright line."],
  seo: ["SEO defaults", "Default title and description for search and sharing."],
};

const siteTabs = (active: string) => tabs([
  { href: "/admin/site", label: "Sections", active: active === "sections" },
  { href: "/admin/site/pages", label: "Landing pages", active: active === "pages" },
  { href: "/admin/site/redirects", label: "Redirects", active: active === "redirects" },
]);

function sectionForm(key: SiteKey, v: any): SafeHtml {
  switch (key) {
    case "announcement": return html`${checkbox("enabled", "Show the banner", Boolean(v.enabled))}<div class="form-grid">${field({ label: "Text", name: "text", value: v.text, full: true })}${field({ label: "Link label", name: "linkLabel", value: v.linkLabel })}${field({ label: "Link", name: "href", value: v.href })}</div>`;
    case "hero": return html`<div class="form-grid">${field({ label: "Badge", name: "badge", value: v.badge })}${field({ label: "Headline (new line = line break)", name: "title", type: "textarea", rows: 5, value: v.title, full: true })}${field({ label: "Introduction", name: "lead", type: "textarea", rows: 3, value: v.lead, full: true })}
      ${field({ label: "Primary button", name: "primaryLabel", value: v.primaryLabel })}${field({ label: "Primary link", name: "primaryHref", value: v.primaryHref })}${field({ label: "Secondary button", name: "secondaryLabel", value: v.secondaryLabel })}${field({ label: "Secondary link", name: "secondaryHref", value: v.secondaryHref })}</div>`;
    case "home_sections": return html`<div class="checks">${Object.keys(SITE_DEFAULTS.home_sections).map((k) => checkbox(k, k.replace(/^\w/, (c) => c.toUpperCase()), Boolean(v[k])))}</div>`;
    case "cta": return html`<div class="form-grid">${field({ label: "Title", name: "title", value: v.title, full: true })}${field({ label: "Text", name: "body", type: "textarea", rows: 3, value: v.body, full: true })}${field({ label: "Button", name: "label", value: v.label })}${field({ label: "Link", name: "href", value: v.href })}</div>`;
    case "testimonials": return field({ label: "One per line: quote | name | detail", name: "lines", type: "textarea", rows: 8, full: true, value: v.map((t: any) => `${t.quote} | ${t.name} | ${t.detail}`).join("\n") });
    case "faq": return field({ label: "Blocks separated by a blank line. First line is the question, the rest is the answer.", name: "blocks", type: "textarea", rows: 16, full: true, value: v.map((f: any) => `${f.q}\n${f.a}`).join("\n\n") });
    case "story": return html`<div class="form-grid">${field({ label: "Headline", name: "title", value: v.title, full: true })}${field({ label: "Introduction", name: "lead", type: "textarea", rows: 2, value: v.lead, full: true })}${field({ label: "Body (Markdown)", name: "body", type: "textarea", rows: 14, value: v.body, full: true })}</div>`;
    case "footer": return html`<div class="form-grid">${field({ label: "Tagline", name: "tagline", type: "textarea", rows: 2, value: v.tagline, full: true })}${field({ label: "Copyright line", name: "copyright", value: v.copyright })}${field({ label: "Right-hand note", name: "note", value: v.note })}</div>`;
    case "seo": return html`<div class="form-grid">${field({ label: "Default title", name: "title", value: v.title, full: true })}${field({ label: "Default description", name: "description", type: "textarea", rows: 3, value: v.description, full: true, maxlength: 300 })}</div>`;
  }
}

function readSection(ctx: Context, key: SiteKey): any {
  const s = (k: string, max = 2000) => ctx.str(k, max);
  switch (key) {
    case "announcement": return { enabled: ctx.bool("enabled"), text: s("text", 200), linkLabel: s("linkLabel", 60), href: s("href", 300) };
    case "hero": return { badge: s("badge", 80), title: s("title", 300), lead: s("lead", 600), primaryLabel: s("primaryLabel", 60), primaryHref: s("primaryHref", 300), secondaryLabel: s("secondaryLabel", 60), secondaryHref: s("secondaryHref", 300) };
    case "home_sections": return Object.fromEntries(Object.keys(SITE_DEFAULTS.home_sections).map((k) => [k, ctx.bool(k)]));
    case "cta": return { title: s("title", 120), body: s("body", 500), label: s("label", 60), href: s("href", 300) };
    case "testimonials": return s("lines", 8000).split("\n").map((l) => l.split("|").map((x) => x.trim())).filter((p) => p[0]).map(([quote, name = "", detail = ""]) => ({ quote, name, detail }));
    case "faq": return s("blocks", 20000).split(/\n\s*\n/).map((b) => b.trim().split("\n")).filter((b) => b[0]).map(([q, ...a]) => ({ q: q.trim(), a: a.join(" ").trim() }));
    case "story": return { title: s("title", 200), lead: s("lead", 400), body: s("body", 20000) };
    case "footer": return { tagline: s("tagline", 300), copyright: s("copyright", 200), note: s("note", 100) };
    case "seo": return { title: s("title", 120), description: s("description", 300) };
  }
}

export function registerAdminSite(r: Router) {
  r.get("/admin/site", requireCap("site.write"), (ctx) => {
    const state = siteDraftState();
    const drafts = SITE_KEYS.filter((k) => state[k]?.hasDraft);
    adminView(ctx, "site", "Website Builder", html`${siteTabs("sections")}
<div class="notice row-between"><span>${drafts.length ? html`<strong>${drafts.length}</strong> section(s) have unpublished drafts.` : "Everything is published."} Preview drafts on the live site before publishing.</span>
  <span class="page-actions"><a class="btn small" href="${previewLink(ctx, "/")}" target="_blank" rel="noopener">Preview site</a>${drafts.length && ctx.user!.caps.has("site.publish") ? postButton(ctx, "/admin/site/publish", "Publish all", { className: "btn small primary", confirm: "Publish all draft changes to the live site?" }) : ""}</span></div>
${table(["Section", "Status", "Last change", ""], SITE_KEYS.map((k) => [html`<strong>${LABELS[k][0]}</strong><span class="hint">${LABELS[k][1]}</span>`,
      state[k]?.hasDraft ? pill("Draft", "warn") : state[k] ? statusPill("published") : pill("Default"), state[k] ? fmtDateTime(state[k].updatedAt) : "—", html`<a class="btn small" href="/admin/site/${k}">Edit</a>`]))}`, { sub: "Hero sections, navigation copy, footer, landing pages, SEO and banners — draft, preview, publish." });
  });

  r.get("/admin/site/pages", requireCap("site.write"), (ctx) => {
    adminView(ctx, "site", "Landing pages", html`${siteTabs("pages")}
${table(["Page", "Address", "Status", "Updated", ""], listPages().map((p) => [p.title, html`<a href="${p.status === "published" ? siteUrl(`/p/${p.slug}`) : previewLink(ctx, `/p/${p.slug}`)}" target="_blank" rel="noopener">/p/${p.slug}</a>`, html`${statusPill(p.status)}${p.draft_body ? pill("Unpublished edits", "warn") : ""}`, fmtDateTime(p.updated_at), html`<a class="btn small" href="/admin/site/pages/${p.id}">Edit</a>`]), { empty: "No landing pages yet." })}`, { actions: html`<a class="btn small primary" href="/admin/site/pages/new">New landing page</a>` });
  });

  r.get("/admin/site/pages/:id", requireCap("site.write"), (ctx) => {
    const p = ctx.params.id === "new" ? null : getPage(ctx.params.id);
    if (ctx.params.id !== "new" && !p) throw new HttpError(404, "Page not found.");
    adminView(ctx, "site", p ? `Edit: ${p.title}` : "New landing page", html`${siteTabs("pages")}
<form class="form-shell wide" method="post" action="/admin/site/pages/${p?.id ?? "new"}">${csrf(ctx)}<div class="form-grid">
  ${field({ label: "Title", name: "title", value: p?.title, required: true })}${field({ label: "Address (slug)", name: "slug", value: p?.slug, hint: "/p/your-slug" })}
  ${field({ label: "Content (Markdown)", name: "body", type: "textarea", rows: 16, value: p?.draft_body ?? p?.body ?? "", full: true })}
  ${field({ label: "SEO title", name: "seo_title", value: p?.seo_title })}${field({ label: "SEO description", name: "seo_description", value: p?.seo_description })}
</div>${checkbox("noindex", "Hide from search engines (noindex)", Boolean(p?.noindex))}
<div class="form-actions">${p ? html`<a class="btn ghost" href="${previewLink(ctx, `/p/${p.slug}`)}" target="_blank" rel="noopener">Preview</a>` : ""}<button class="btn" type="submit" name="intent" value="draft">Save draft</button>${ctx.user!.caps.has("site.publish") ? html`<button class="btn primary" type="submit" name="intent" value="publish">Publish</button>` : ""}</div></form>`);
  });

  r.post("/admin/site/pages/:id", requireCap("site.write"), (ctx) => attempt(ctx, "/admin/site/pages", () => {
    const publish = ctx.str("intent") === "publish";
    if (publish && !ctx.user!.caps.has("site.publish")) throw new Error("Publishing requires site.publish.");
    const title = ctx.str("title", 200);
    if (!title) throw new Error("A title is required.");
    const slug = slugify(ctx.str("slug", 80) || title);
    const body = ctx.str("body", 50_000);
    const now = clock.iso();
    const meta = { title, slug, seo_title: ctx.str("seo_title", 120), seo_description: ctx.str("seo_description", 300), noindex: ctx.bool("noindex") ? 1 : 0, updated_by: ctx.user!.id, updated_at: now };
    let id = ctx.params.id;
    if (id === "new") {
      id = newId("page");
      insert("pages", { id, ...meta, body: publish ? body : "", draft_body: publish ? null : body, status: publish ? "published" : "draft", created_at: now, published_at: publish ? now : null });
    } else update("pages", id, { ...meta, ...(publish ? { body, draft_body: null, status: "published", published_at: now } : { draft_body: body }) });
    audit(ctx.user!.id, publish ? "page.published" : "page.draft_saved", { type: "page", id });
    return publish ? "Page published." : "Draft saved.";
  }));

  r.get("/admin/site/redirects", requireCap("site.write"), (ctx) => {
    const rows = all<{ from_path: string; to_path: string; status_code: number }>("SELECT * FROM redirects ORDER BY from_path");
    adminView(ctx, "site", "Redirects", html`${siteTabs("redirects")}
<form class="panel form-grid" method="post" action="/admin/site/redirects">${csrf(ctx)}${field({ label: "From path", name: "from", placeholder: "/old-page", required: true })}${field({ label: "To", name: "to", placeholder: "/new-page", required: true })}${field({ label: "Type", name: "code", type: "select", options: [["301", "Permanent (301)"], ["302", "Temporary (302)"]] })}<div class="form-actions"><button class="btn small primary" type="submit">Add redirect</button></div></form>
${table(["From", "To", "Type", ""], rows.map((x) => [x.from_path, x.to_path, x.status_code, postButton(ctx, "/admin/site/redirects/delete", "Remove", { className: "btn small ghost", fields: { from: x.from_path } })]), { empty: "No redirects." })}`);
  });

  r.post("/admin/site/redirects", requireCap("site.write"), (ctx) => attempt(ctx, "/admin/site/redirects", () => {
    const from = ctx.str("from", 300), to = ctx.str("to", 300);
    if (!from.startsWith("/") || !(to.startsWith("/") || to.startsWith("https://"))) throw new Error("Paths must start with / (destination may be https://).");
    run("INSERT INTO redirects (from_path, to_path, status_code, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(from_path) DO UPDATE SET to_path = excluded.to_path, status_code = excluded.status_code", from, to, ctx.str("code") === "302" ? 302 : 301, clock.iso());
    audit(ctx.user!.id, "redirect.saved", { type: "redirect", id: from }, { after: { to } });
    return "Redirect saved.";
  }));

  r.post("/admin/site/redirects/delete", requireCap("site.write"), (ctx) => attempt(ctx, "/admin/site/redirects", () => {
    run("DELETE FROM redirects WHERE from_path = ?", ctx.str("from", 300));
    audit(ctx.user!.id, "redirect.deleted", { type: "redirect", id: ctx.str("from", 300) });
    return "Redirect removed.";
  }));

  r.post("/admin/site/publish", requireCap("site.publish"), (ctx) => attempt(ctx, "/admin/site", () => { publishSite(ctx.user!.id); return "Website changes are live."; }));

  r.get("/admin/site/:key", requireCap("site.write"), (ctx) => {
    const key = ctx.params.key as SiteKey;
    if (!SITE_KEYS.includes(key)) throw new HttpError(404, "Unknown section.");
    const state = siteDraftState()[key];
    adminView(ctx, "site", LABELS[key][0], html`${siteTabs("sections")}
<form class="form-shell wide" method="post" action="/admin/site/${key}">${csrf(ctx)}<p class="hint">${LABELS[key][1]}${state?.hasDraft ? " · You are editing an unpublished draft." : ""}</p>
${sectionForm(key, getSite(key, true))}
<div class="form-actions">${state?.hasDraft ? html`<button class="btn ghost" type="submit" formaction="/admin/site/${key}/discard">Discard draft</button>` : ""}<a class="btn ghost" href="${previewLink(ctx, "/")}" target="_blank" rel="noopener">Preview</a><button class="btn" type="submit" name="intent" value="draft">Save draft</button>${ctx.user!.caps.has("site.publish") ? html`<button class="btn primary" type="submit" name="intent" value="publish">Save & publish</button>` : ""}</div></form>`);
  });

  r.post("/admin/site/:key", requireCap("site.write"), (ctx) => attempt(ctx, `/admin/site/${ctx.params.key}`, () => {
    const key = ctx.params.key as SiteKey;
    if (!SITE_KEYS.includes(key)) throw new Error("Unknown section.");
    saveSiteDraft(key, readSection(ctx, key), ctx.user!.id);
    if (ctx.str("intent") === "publish") {
      if (!ctx.user!.caps.has("site.publish")) throw new Error("Publishing requires site.publish.");
      publishSite(ctx.user!.id, [key]);
      return "Published.";
    }
    return "Draft saved — preview it on the site.";
  }));

  r.post("/admin/site/:key/discard", requireCap("site.write"), (ctx) => attempt(ctx, "/admin/site", () => { discardSiteDraft(ctx.params.key as SiteKey, ctx.user!.id); return "Draft discarded."; }));
}
