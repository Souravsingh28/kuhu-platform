import { all, insert, one, run, tx, update } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { slugify } from "../lib/format.ts";
import { plainText } from "../lib/markdown.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { circleMembership } from "./community.ts";
import { hasAnyAccess, hasFeature, type Entitlements } from "./entitlements.ts";

export type ArticleStatus = "draft" | "in_review" | "scheduled" | "published" | "archived";
export interface ArticleRow {
  id: string; slug: string; title: string; excerpt: string; body: string; symbol: string; cover_media_id: string | null; category: string;
  author_id: string | null; author_name: string; status: ArticleStatus; visibility: "public" | "members" | "plans" | "circle";
  circle_id: string | null; publish_at: string | null; published_at: string | null; seo_title: string; seo_description: string;
  noindex: number; views: number; created_at: string; updated_at: string;
}

export const CATEGORIES = ["Journal", "Living Library", "Practice", "Audio", "Salon notes", "Guides"];
export const getArticle = (id: string) => one<ArticleRow>("SELECT * FROM articles WHERE id = ?", id);
export const getArticleBySlug = (slug: string) => one<ArticleRow>("SELECT * FROM articles WHERE slug = ?", slug);
export const articlePlanIds = (id: string) => all<{ plan_id: string }>("SELECT plan_id FROM article_plan_access WHERE article_id = ?", id).map((r) => r.plan_id);

export interface ReadDecision { allowed: boolean; teaser: boolean; reason: string }

/** Per-piece visibility: public, any paid plan, selected plans, or a specific circle. */
export function articleAccess(a: ArticleRow, viewer: { id: string; caps: Set<string> } | null, ent: Entitlements): ReadDecision {
  if (viewer?.caps.has("content.write")) return { allowed: true, teaser: false, reason: "" };
  if (a.status !== "published") return { allowed: false, teaser: false, reason: "Not published." };
  if (a.visibility === "public") return { allowed: true, teaser: false, reason: "" };
  if (!viewer) return { allowed: false, teaser: true, reason: "This piece is for KUHU members." };
  if (a.visibility === "members") {
    if (hasFeature(ent, "journal")) return { allowed: true, teaser: false, reason: "" };
    return { allowed: false, teaser: true, reason: hasAnyAccess(ent, "journal") ? "The full members' journal is included with a higher tier." : "This piece is for KUHU members." };
  }
  if (a.visibility === "plans") {
    const plans = articlePlanIds(a.id);
    if (plans.some((p) => ent.planIds.includes(p))) return { allowed: true, teaser: false, reason: "" };
    return { allowed: false, teaser: true, reason: "This piece is reserved for selected membership tiers." };
  }
  if (a.visibility === "circle" && a.circle_id) {
    if (circleMembership(a.circle_id, viewer.id)?.status === "active") return { allowed: true, teaser: false, reason: "" };
    return { allowed: false, teaser: true, reason: "This piece belongs to a KUHU Circle." };
  }
  return { allowed: false, teaser: false, reason: "Unavailable." };
}

export function listPublished(opts: { visibility?: ArticleRow["visibility"][]; category?: string; limit?: number; q?: string } = {}) {
  const where = ["status = 'published'"];
  const params: string[] = [];
  if (opts.visibility?.length) where.push(`visibility IN (${opts.visibility.map(() => "?").join(",")})`), params.push(...opts.visibility);
  if (opts.category) where.push("category = ?"), params.push(opts.category);
  if (opts.q) where.push("(title LIKE ? OR excerpt LIKE ?)"), params.push(`%${opts.q}%`, `%${opts.q}%`);
  return all<ArticleRow>(`SELECT * FROM articles WHERE ${where.join(" AND ")} ORDER BY published_at DESC LIMIT ${opts.limit ?? 50}`, ...params);
}

export interface ArticleInput {
  title: string; slug: string; excerpt: string; body: string; category: string; symbol: string; author_name: string;
  visibility: ArticleRow["visibility"]; circle_id: string | null; plan_ids: string[]; seo_title: string; seo_description: string;
  noindex: boolean; cover_media_id: string | null;
}

function uniqueSlug(base: string, excludeId?: string) {
  let slug = slugify(base);
  for (let i = 2; one("SELECT 1 FROM articles WHERE slug = ? AND id != ?", slug, excludeId ?? ""); i++) slug = `${slugify(base)}-${i}`;
  return slug;
}

export function saveArticle(id: string | null, input: ArticleInput, actorId: string, note = ""): ArticleRow {
  const now = clock.iso();
  const excerpt = input.excerpt || plainText(input.body, 180);
  return tx(() => {
    const fields = {
      title: input.title, slug: uniqueSlug(input.slug || input.title, id ?? undefined), excerpt, body: input.body, category: input.category,
      symbol: input.symbol, author_name: input.author_name, visibility: input.visibility, circle_id: input.visibility === "circle" ? input.circle_id : null,
      seo_title: input.seo_title, seo_description: input.seo_description, noindex: input.noindex ? 1 : 0, cover_media_id: input.cover_media_id, updated_at: now,
    };
    let articleId = id;
    if (articleId) update("articles", articleId, fields);
    else {
      articleId = newId("art");
      insert("articles", { id: articleId, ...fields, author_id: actorId, status: "draft", views: 0, created_at: now });
    }
    run("DELETE FROM article_plan_access WHERE article_id = ?", articleId);
    if (input.visibility === "plans") for (const p of input.plan_ids) insert("article_plan_access", { article_id: articleId, plan_id: p });
    insert("content_revisions", { id: newId("rev"), article_id: articleId, title: input.title, excerpt, body: input.body, editor_id: actorId, note, created_at: now });
    audit(actorId, id ? "content.updated" : "content.created", { type: "article", id: articleId }, { meta: { title: input.title } });
    return getArticle(articleId)!;
  });
}

/** Autosave updates the working copy without creating a revision. */
export function autosaveArticle(id: string, patch: { title: string; excerpt: string; body: string }) {
  update("articles", id, { ...patch, updated_at: clock.iso() });
}

/** Editorial workflow: author → editor review → publish (or schedule); archive and rollback. */
export function transitionArticle(id: string, to: ArticleStatus, actor: { id: string; caps: Set<string> }, publishAt?: string | null) {
  const a = getArticle(id)!;
  const needsPublish = to === "published" || to === "scheduled" || a.status === "published";
  if (needsPublish && !actor.caps.has("content.publish")) throw new Error("Publishing requires editor approval.");
  const patch: Record<string, string | null> = { status: to, updated_at: clock.iso() };
  if (to === "published") { patch.published_at = a.published_at ?? clock.iso(); patch.publish_at = null; }
  if (to === "scheduled") {
    if (!publishAt || publishAt <= clock.iso()) throw new Error("Choose a future publishing time.");
    patch.publish_at = publishAt;
  }
  update("articles", id, patch);
  audit(actor.id, `content.${to}`, { type: "article", id }, { before: { status: a.status }, after: { status: to, publishAt: publishAt ?? null } });
}

export function rollbackArticle(id: string, revisionId: string, actorId: string) {
  const r = one<{ title: string; excerpt: string; body: string; created_at: string }>("SELECT * FROM content_revisions WHERE id = ? AND article_id = ?", revisionId, id);
  if (!r) throw new Error("Revision not found.");
  tx(() => {
    update("articles", id, { title: r.title, excerpt: r.excerpt, body: r.body, updated_at: clock.iso() });
    insert("content_revisions", { id: newId("rev"), article_id: id, title: r.title, excerpt: r.excerpt, body: r.body, editor_id: actorId, note: `Rolled back to ${r.created_at}`, created_at: clock.iso() });
    audit(actorId, "content.rollback", { type: "article", id }, { meta: { revisionId } });
  });
}

export const revisions = (id: string) =>
  all<{ id: string; title: string; note: string; created_at: string; editor: string | null }>(
    "SELECT r.id, r.title, r.note, r.created_at, p.display_name AS editor FROM content_revisions r LEFT JOIN user_profiles p ON p.user_id = r.editor_id WHERE r.article_id = ? ORDER BY r.created_at DESC LIMIT 30", id,
  );

export function publishScheduled() {
  const due = all<{ id: string }>("SELECT id FROM articles WHERE status = 'scheduled' AND publish_at <= ?", clock.iso());
  for (const a of due) {
    update("articles", a.id, { status: "published", published_at: clock.iso(), publish_at: null, updated_at: clock.iso() });
    audit(null, "content.published_on_schedule", { type: "article", id: a.id });
  }
}

export const savedArticleIds = (userId: string) => new Set(all<{ article_id: string }>("SELECT article_id FROM saved_articles WHERE user_id = ?", userId).map((r) => r.article_id));

export function toggleSaved(userId: string, articleId: string): boolean {
  if (one("SELECT 1 FROM saved_articles WHERE user_id = ? AND article_id = ?", userId, articleId)) {
    run("DELETE FROM saved_articles WHERE user_id = ? AND article_id = ?", userId, articleId);
    return false;
  }
  insert("saved_articles", { user_id: userId, article_id: articleId, created_at: clock.iso() });
  return true;
}

export const incrementViews = (id: string) => run("UPDATE articles SET views = views + 1 WHERE id = ?", id);
