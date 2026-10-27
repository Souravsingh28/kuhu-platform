import { all, run } from "../../db/index.ts";
import { fmtDate } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html, raw } from "../../lib/html.ts";
import { audit } from "../../domain/audit.ts";
import { deleteMedia, FOLDERS, getMedia, listMedia, mediaUrl, saveUpload } from "../../domain/media.ts";
import { csrf, field, postButton, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt } from "./kit.ts";

/** Anyone whose job involves images may use the gallery picker. */
const MEDIA_CAPS = ["media.write", "content.write", "site.write", "events.write", "commerce.write", "partner.own", "community.write", "hr.write", "expenses.submit"] as const;
const mediaGuard = requireCap(...MEDIA_CAPS);

const toJson = (m: NonNullable<ReturnType<typeof getMedia>>) => ({ id: m.id, url: mediaUrl(m), alt: m.alt, name: m.original_name, folder: m.folder, width: m.width, height: m.height, size: m.size, visibility: m.visibility });

export function registerAdminMedia(r: Router) {
  r.get("/admin/content/media", mediaGuard, (ctx) => {
    const folder = ctx.query.get("folder") ?? "";
    const q = (ctx.query.get("q") ?? "").slice(0, 60);
    const items = listMedia({ folder: folder || undefined, q: q || undefined, includePrivate: true, limit: 240 });
    const counts = Object.fromEntries(all<{ folder: string; n: number }>("SELECT folder, COUNT(*) AS n FROM media_assets GROUP BY folder").map((x) => [x.folder, x.n]));
    adminView(ctx, "media", "Media gallery", html`${tabs([{ href: "/admin/content", label: "Articles", active: false }, { href: "/admin/content/media", label: "Media gallery", active: true }, { href: "/admin/engagement/campaigns", label: "Newsletters", active: false }])}
<form class="panel upload-zone" method="post" action="/admin/content/media" enctype="multipart/form-data" data-dropzone>${csrf(ctx)}
  <div class="dropzone-inner"><span class="dropzone-symbol" aria-hidden="true">◇</span><p><strong>Drop images here</strong> or choose files</p><p class="hint">PNG, JPEG, WebP or GIF · up to 5 MB each · checked from the file itself</p>
    <label class="btn small primary upload-btn">Choose files<input type="file" name="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple required data-dropzone-input></label></div>
  <div class="form-grid">
    ${field({ label: "Folder", name: "folder", type: "select", value: folder || "Library", options: FOLDERS.filter((f) => f !== "Members") })}
    ${field({ label: "Alt text (blank = from file name)", name: "alt" })}${field({ label: "Credit", name: "credit" })}${field({ label: "Licence", name: "license", placeholder: "Owned / CC BY 4.0" })}
    ${field({ label: "Visibility", name: "visibility", type: "select", options: [["public", "Public (cacheable)"], ["private", "Private original (signed, expiring links)"]] })}
  </div><div class="form-actions"><span class="hint" data-dropzone-count></span><button class="btn primary" type="submit">Upload</button></div>
</form>
<form class="toolbar" method="get"><div class="search-box"><label class="sr-only" for="mq">Search</label><input id="mq" class="input" name="q" value="${q}" placeholder="Search by name or alt text"></div><input type="hidden" name="folder" value="${folder}"><button class="btn small">Search</button></form>
<div class="filter-row spaced">${["", ...FOLDERS].map((f) => html`<a class="filter-chip ${folder === f ? "active" : ""}" href="/admin/content/media${f ? `?folder=${encodeURIComponent(f)}` : ""}">${f || "All"}${f && counts[f] ? ` · ${counts[f]}` : ""}</a>`)}</div>
${items.length ? html`<div class="media-grid">${items.map((m) => html`<figure class="panel media-item" data-reveal>
  <div class="media-frame">${raw(`<img src="${mediaUrl(m)}" alt="" loading="lazy">`)}${m.visibility === "private" ? html`<span class="card-badge">Private</span>` : ""}</div>
  <figcaption><strong>${m.original_name}</strong><span class="hint">${m.width && m.height ? `${m.width}×${m.height} · ` : ""}${Math.round(m.size / 1024)} KB · ${m.folder} · ${fmtDate(m.created_at)}</span>
  <details><summary class="text-link">Details</summary><form method="post" action="/admin/content/media/${m.id}" class="media-edit">${csrf(ctx)}
    ${field({ label: "Alt text", name: "alt", value: m.alt })}${field({ label: "Credit", name: "credit", value: m.credit })}${field({ label: "Licence", name: "license", value: m.license })}
    ${field({ label: "Folder", name: "folder", type: "select", value: m.folder, options: FOLDERS })}<button class="btn small" type="submit">Save</button></form>
    ${m.visibility === "public" ? html`<code class="copyable" data-copy title="Click to copy">![${m.alt}](/media/${m.id})</code>` : ""}
    ${postButton(ctx, `/admin/content/media/${m.id}/delete`, "Delete image", { className: "link-button danger", confirm: "Delete this image? Anything using it will fall back to its symbol." })}</details></figcaption></figure>`)}</div>`
      : html`<div class="empty-state">No images yet — drop some above.</div>`}`, { sub: "One gallery for the whole platform: journal covers, event and product photography, brand assets, people and receipts." });
  });

  r.post("/admin/content/media", mediaGuard, (ctx) => attempt(ctx, `/admin/content/media?folder=${encodeURIComponent(ctx.str("folder", 40))}`, () => {
    const files = ctx.files.filter((f) => f.field === "file" && f.data.length);
    if (!files.length) throw new Error("Choose at least one image.");
    const saved = files.map((f) => saveUpload(f, { alt: files.length === 1 ? ctx.str("alt", 300) : "", visibility: ctx.str("visibility") === "private" ? "private" : "public", folder: ctx.str("folder", 40), credit: ctx.str("credit", 200), license: ctx.str("license", 200), actorId: ctx.user!.id }));
    return `${saved.length} image${saved.length === 1 ? "" : "s"} uploaded.`;
  }));

  r.post("/admin/content/media/:id/delete", mediaGuard, (ctx) => attempt(ctx, "/admin/content/media", () => { deleteMedia(ctx.params.id, ctx.user!.id); return "Image deleted."; }));

  r.post("/admin/content/media/:id", mediaGuard, (ctx) => attempt(ctx, "/admin/content/media", () => {
    if (!getMedia(ctx.params.id)) throw new Error("Not found.");
    run("UPDATE media_assets SET alt = ?, credit = ?, license = ?, folder = ? WHERE id = ?", ctx.str("alt", 300), ctx.str("credit", 200), ctx.str("license", 200), FOLDERS.includes(ctx.str("folder")) ? ctx.str("folder") : "Library", ctx.params.id);
    audit(ctx.user!.id, "media.updated", { type: "media", id: ctx.params.id });
    return "Details saved.";
  }));

  // ---- JSON API used by the gallery picker ----
  r.get("/admin/api/media", mediaGuard, (ctx) => {
    ctx.json({ folders: FOLDERS.filter((f) => f !== "Members"), items: listMedia({ q: (ctx.query.get("q") ?? "").slice(0, 60) || undefined, folder: ctx.query.get("folder") || undefined, limit: 120 }).map(toJson) });
  });

  r.post("/admin/api/media", mediaGuard, (ctx: Context) => {
    try {
      const m = saveUpload(ctx.files.find((f) => f.field === "file"), { alt: ctx.str("alt", 300), folder: ctx.str("folder", 40), actorId: ctx.user!.id });
      ctx.json({ ok: true, item: toJson(m) });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      ctx.json({ ok: false, error: (e as Error).message }, 422);
    }
  });
}
