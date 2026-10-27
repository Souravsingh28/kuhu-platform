import { all, insert, one, run, update } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDateTime, fromLocalInput, toLocalInput } from "../../lib/format.ts";
import { HttpError, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { renderMarkdown } from "../../lib/markdown.ts";
import { audit } from "../../domain/audit.ts";
import {
  articlePlanIds, autosaveArticle, CATEGORIES, getArticle, revisions, rollbackArticle, saveArticle, transitionArticle, type ArticleInput, type ArticleRow,
} from "../../domain/content.ts";
import { listPlans } from "../../domain/plans.ts";
import { mediaField } from "../../views/media.ts";
import { checkbox, csrf, field, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { siteUrl } from "../../config.ts";
import { adminView, attempt } from "./kit.ts";

const contentTabs = (active: string) => tabs([
  { href: "/admin/content", label: "Articles", active: active === "articles" },
  { href: "/admin/content/media", label: "Media gallery", active: active === "media" },
  { href: "/admin/engagement/campaigns", label: "Newsletters", active: false },
]);


function readArticle(ctx: Parameters<Parameters<Router["post"]>[1]>[0]): ArticleInput {
  const title = ctx.str("title", 200);
  if (!title) throw new Error("A title is required.");
  const visibility = (["public", "members", "plans", "circle"].includes(ctx.str("visibility")) ? ctx.str("visibility") : "public") as ArticleRow["visibility"];
  if (visibility === "plans" && !ctx.arr("plans").length) throw new Error("Choose at least one plan for plan-restricted pieces.");
  if (visibility === "circle" && !ctx.str("circle_id")) throw new Error("Choose a circle.");
  return {
    title, slug: ctx.str("slug", 100), excerpt: ctx.str("excerpt", 400), body: ctx.str("body", 200_000), category: CATEGORIES.includes(ctx.str("category")) ? ctx.str("category") : "Journal",
    symbol: ctx.str("symbol", 4) || "△", author_name: ctx.str("author_name", 100) || "KUHU Editorial", visibility, circle_id: ctx.str("circle_id", 60) || null,
    plan_ids: ctx.arr("plans"), seo_title: ctx.str("seo_title", 120), seo_description: ctx.str("seo_description", 300), noindex: ctx.bool("noindex"), cover_media_id: ctx.str("cover_media_id", 60) || null,
  };
}

export function registerAdminContent(r: Router) {
  r.get("/admin/content", requireCap("content.write"), (ctx) => {
    const status = ctx.query.get("status") ?? "";
    const rows = all<ArticleRow>(`SELECT * FROM articles ${status ? "WHERE status = ?" : ""} ORDER BY updated_at DESC LIMIT 200`, ...(status ? [status] : []));
    const counts = Object.fromEntries(all<{ status: string; n: number }>("SELECT status, COUNT(*) AS n FROM articles GROUP BY status").map((x) => [x.status, x.n]));
    adminView(ctx, "content", "Content Studio", html`${contentTabs("articles")}
<div class="filter-row spaced">${["", "draft", "in_review", "scheduled", "published", "archived"].map((s) => html`<a class="filter-chip ${status === s ? "active" : ""}" href="/admin/content${s ? `?status=${s}` : ""}">${s ? s.replace("_", " ") : "All"}${s && counts[s] ? ` (${counts[s]})` : ""}</a>`)}</div>
${table(["Title", "Category", "Visibility", "Status", "Views", "Updated", ""], rows.map((a) => [html`<strong>${a.symbol} ${a.title}</strong><span class="hint">/journal/${a.slug}</span>`, a.category, a.visibility,
      html`${statusPill(a.status)}${a.status === "scheduled" ? html`<span class="hint">${fmtDateTime(a.publish_at)}</span>` : ""}`, a.views, fmtDateTime(a.updated_at), html`<a class="btn small" href="/admin/content/${a.id}">Edit</a>`]), { empty: "No articles here." })}`,
    { sub: "Author → editor review → publish. Every save is a revision you can roll back to.", actions: html`<a class="btn small primary" href="/admin/content/new">New article</a>` });
  });

  r.post("/admin/content/preview", requireCap("content.write"), (ctx) => ctx.json({ html: renderMarkdown(ctx.str("body", 200_000)) }));

  r.get("/admin/content/:id", requireCap("content.write"), (ctx) => {
    const a = ctx.params.id === "new" ? null : getArticle(ctx.params.id);
    if (ctx.params.id !== "new" && !a) throw new HttpError(404, "Article not found.");
    const plans = a ? articlePlanIds(a.id) : [];
    const circles = all<{ id: string; name: string }>("SELECT id, name FROM circles WHERE status = 'active' ORDER BY name");
    const canPublish = ctx.user!.caps.has("content.publish");
    adminView(ctx, "content", a ? `Edit: ${a.title}` : "New article", html`${contentTabs("articles")}
<form class="editor" method="post" action="/admin/content/${a?.id ?? "new"}" data-editor ${a ? html`data-autosave="/admin/content/${a.id}/autosave"` : ""}>${csrf(ctx)}
  <div class="editor-main panel">
    ${field({ label: "Title", name: "title", value: a?.title, required: true })}
    <div class="md-toolbar" role="toolbar" aria-label="Formatting">${[["**", "**", "Bold"], ["*", "*", "Italic"], ["\n## ", "", "Heading"], ["\n> ", "", "Quote"], ["\n- ", "", "List"], ["[", "](https://)", "Link"], ["\n![Alt text](", ")", "Image"], ["\n::: gallery\n", "\n:::", "Gallery"], ["\n@[video](", ")", "Video"]].map(([b, e, l]) => html`<button type="button" class="btn small ghost" data-md-before="${b}" data-md-after="${e}">${l}</button>`)}<button type="button" class="btn small" data-md-preview>Preview</button></div>
    <div class="editor-panes">${field({ label: "Body (Markdown)", name: "body", type: "textarea", rows: 22, value: a?.body ?? "", full: true })}<div class="prose md-preview" data-md-output hidden></div></div>
    ${field({ label: "Excerpt (blank = first lines)", name: "excerpt", type: "textarea", rows: 2, value: a?.excerpt })}
    <p class="hint" data-autosave-status>${a ? `Last saved ${fmtDateTime(a.updated_at)}` : "Save once to enable autosave."}</p>
  </div>
  <aside class="editor-side">
    <section class="panel"><h2>Workflow</h2><p>${a ? statusPill(a.status) : statusPill("draft")}${a?.status === "scheduled" ? html` <span class="hint inline">${fmtDateTime(a.publish_at)}</span>` : ""}</p>
      <div class="stack">
        <button class="btn" type="submit" name="intent" value="save">Save draft</button>
        ${a && a.status === "draft" ? html`<button class="btn ghost" type="submit" name="intent" value="in_review">Submit for review</button>` : ""}
        ${canPublish ? html`<button class="btn primary" type="submit" name="intent" value="published">${a?.status === "published" ? "Update live piece" : "Publish now"}</button>
          ${field({ label: "Schedule for", name: "publish_at", type: "datetime-local", value: toLocalInput(a?.publish_at) })}<button class="btn ghost" type="submit" name="intent" value="scheduled">Schedule</button>` : html`<p class="hint">An editor publishes after review.</p>`}
        ${a && ["published", "scheduled", "in_review"].includes(a.status) && canPublish ? html`<button class="btn ghost" type="submit" name="intent" value="draft">Return to draft</button>` : ""}
        ${a && a.status !== "archived" && canPublish ? html`<button class="btn ghost" type="submit" name="intent" value="archived">Archive</button>` : ""}
        ${a ? html`<a class="btn ghost" href="${siteUrl(`/journal/${a.slug}`)}" target="_blank" rel="noopener">View on site</a>` : ""}
      </div></section>
    <section class="panel"><h2>Visibility</h2>
      ${field({ label: "Who can read", name: "visibility", type: "select", value: a?.visibility ?? "public", options: [["public", "Public"], ["members", "Any member (full journal access)"], ["plans", "Selected plans"], ["circle", "A specific circle"]] })}
      <div class="chip-checks">${listPlans().map((p) => html`<label class="chip-check"><input type="checkbox" name="plans" value="${p.id}" ${plans.includes(p.id) ? raw("checked") : ""}><span>${p.label}</span></label>`)}</div>
      ${field({ label: "Circle", name: "circle_id", type: "select", value: a?.circle_id ?? "", options: [["", "—"], ...circles.map((c) => [c.id, c.name] as [string, string])] })}</section>
    <section class="panel"><h2>Details</h2>
      ${field({ label: "Address (slug)", name: "slug", value: a?.slug })}${field({ label: "Category", name: "category", type: "select", value: a?.category ?? "Journal", options: CATEGORIES })}
      ${field({ label: "Symbol", name: "symbol", type: "select", value: a?.symbol ?? "△", options: ["○", "◇", "△", "☾", "✧", "✦", "❦"] })}${field({ label: "Author byline", name: "author_name", value: a?.author_name ?? "KUHU Editorial" })}
      ${mediaField({ name: "cover_media_id", label: "Cover image", value: a?.cover_media_id, folder: "Journal" })}</section>
    <section class="panel"><h2>SEO</h2>${field({ label: "SEO title", name: "seo_title", value: a?.seo_title })}${field({ label: "Meta description", name: "seo_description", type: "textarea", rows: 2, value: a?.seo_description, maxlength: 300 })}${checkbox("noindex", "Hide from search engines", Boolean(a?.noindex))}</section>
  </aside>
</form>
${a ? html`<section class="panel"><h2>Revisions</h2>${table(["When", "Editor", "Title", "Note", ""], revisions(a.id).map((v) => [fmtDateTime(v.created_at), v.editor ?? "—", v.title, v.note, postButton(ctx, `/admin/content/${a.id}/rollback/${v.id}`, "Restore", { className: "btn small ghost", confirm: "Restore this revision?" })]))}</section>` : ""}`, { scripts: [] });
  });

  r.post("/admin/content/:id/autosave", requireCap("content.write"), (ctx) => {
    const a = getArticle(ctx.params.id);
    if (!a) throw new HttpError(404, "Not found.");
    autosaveArticle(a.id, { title: ctx.str("title", 200) || a.title, excerpt: ctx.str("excerpt", 400), body: ctx.str("body", 200_000) });
    ctx.json({ ok: true, savedAt: clock.iso() });
  });

  r.post("/admin/content/:id/rollback/:rev", requireCap("content.write"), (ctx) => attempt(ctx, `/admin/content/${ctx.params.id}`, () => { rollbackArticle(ctx.params.id, ctx.params.rev, ctx.user!.id); return "Revision restored."; }));

  r.post("/admin/content/:id", requireCap("content.write"), (ctx) => attempt(ctx, `/admin/content/${ctx.params.id}`, () => {
    const intent = ctx.str("intent") || "save";
    const article = saveArticle(ctx.params.id === "new" ? null : ctx.params.id, readArticle(ctx), ctx.user!.id, intent === "save" ? "Saved" : `Saved before ${intent}`);
    if (intent !== "save" && !(intent === "published" && article.status === "published")) {
      transitionArticle(article.id, intent as ArticleRow["status"], ctx.user!, intent === "scheduled" ? fromLocalInput(ctx.str("publish_at")) : null);
    }
    ctx.setFlash({ save: "Draft saved.", in_review: "Sent to an editor for review.", published: "Published.", scheduled: "Scheduled.", draft: "Returned to draft.", archived: "Archived." }[intent] ?? "Saved.");
    ctx.redirect(`/admin/content/${article.id}`);
  }));

  void update;
}
