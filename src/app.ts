import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { config, ROOT } from "./config.ts";
import { one } from "./db/index.ts";
import { clock } from "./lib/clock.ts";
import { Context, HttpError, parseBody, Router } from "./lib/http.ts";
import { html } from "./lib/html.ts";
import { hit } from "./lib/ratelimit.ts";
import { randomToken, safeEqual, verifySignedPath } from "./lib/security.ts";
import { buildAuthUser, loadSession } from "./domain/users.ts";
import { findRedirect } from "./domain/site.ts";
import { publicPage } from "./views/layout.ts";
import { hero } from "./views/ui.ts";
import { registerPublic } from "./routes/public.ts";
import { registerAuth } from "./routes/auth.ts";
import { registerCheckout } from "./routes/checkout.ts";
import { registerMember } from "./routes/member.ts";
import { registerCommunity } from "./routes/community.ts";
import { registerMemberCommerce } from "./routes/member-commerce.ts";
import { registerAccount } from "./routes/account.ts";
import { registerApi } from "./routes/api.ts";
import { registerAdmin } from "./routes/admin/index.ts";
import { registerDev, registerDevLogin } from "./routes/dev.ts";
import { registerErp } from "./routes/erp.ts";
import { registerPreview } from "./routes/preview.ts";
import { erpErrorPage } from "./views/erp.ts";

const PUBLIC_DIR = resolve(ROOT, "public");
const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

const LEGACY: Record<string, string> = {
  "/index.html": "/", "/about.html": "/story", "/services.html": "/experiences", "/community.html": "/community", "/discover.html": "/discover",
  "/consultations.html": "/consultations", "/journal.html": "/journal", "/careers.html": "/careers", "/login.html": "/enter",
  "/account.html": "/home", "/privacy.html": "/privacy", "/terms.html": "/terms", "/about": "/story", "/login": "/enter", "/services": "/experiences",
};

function securityHeaders(res: ServerResponse, path: string) {
  const razorpay = path.startsWith("/checkout/razorpay/");
  res.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    `script-src 'self'${razorpay ? " https://checkout.razorpay.com" : ""}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: https:",
    `connect-src 'self' ws: wss:${razorpay ? " https://api.razorpay.com https://lumberjack.razorpay.com" : ""}`,
    `frame-src https://www.youtube-nocookie.com${razorpay ? " https://api.razorpay.com https://checkout.razorpay.com" : ""}`,
    "frame-ancestors 'none'", "form-action 'self'", "base-uri 'self'", "object-src 'none'",
  ].join("; "));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  if (config.isProd) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
}

function serveFile(ctx: Context, file: string, type: string, cache: string) {
  const st = statSync(file);
  ctx.sent = true;
  ctx.res.writeHead(200, { "Content-Type": type, "Content-Length": st.size, "Cache-Control": cache });
  if (ctx.method === "HEAD") { ctx.res.end(); return; }
  createReadStream(file).pipe(ctx.res);
}

function serveStatic(ctx: Context) {
  const rel = normalize(ctx.path.slice("/static/".length)).replace(/^([/\\])+/, "");
  const file = resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR) || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "Not found.");
  serveFile(ctx, file, TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", config.isProd ? "public, max-age=86400" : "no-cache");
}

/** Public media is cacheable; private originals require a short-lived signed URL. */
function serveMedia(ctx: Context) {
  const id = ctx.path.split("/")[2] ?? "";
  const m = one<{ id: string; filename: string; mime: string; visibility: string; scan_status: string }>("SELECT id, filename, mime, visibility, scan_status FROM media_assets WHERE id = ?", id);
  if (!m || m.scan_status !== "clean") throw new HttpError(404, "Not found.");
  if (m.visibility === "private" && !verifySignedPath(config.appSecret, `/media/${m.id}`, ctx.query.get("exp"), ctx.query.get("sig"), clock.ms())) throw new HttpError(403, "This link has expired.");
  const file = join(config.uploadDir, m.filename);
  if (!existsSync(file)) throw new HttpError(404, "Not found.");
  serveFile(ctx, file, m.mime, m.visibility === "private" ? "private, no-store" : "public, max-age=604800");
}

function loadAuth(ctx: Context) {
  const name = ctx.cookieName("kuhu_sid");
  const token = ctx.cookies[name];
  if (!token) return;
  const s = loadSession(token);
  if (!s) { ctx.clearCookie(name); return; }
  ctx.session = s.session;
  ctx.user = buildAuthUser(s.user);
}

function csrfCheck(ctx: Context) {
  const name = ctx.cookieName("kuhu_csrf");
  const cookie = ctx.cookies[name];
  if (!cookie) { ctx.csrfToken = randomToken(24); ctx.setCookie(name, ctx.csrfToken, { maxAgeSec: 60 * 60 * 24 * 30 }); }
  else ctx.csrfToken = cookie;
  if (["GET", "HEAD", "OPTIONS"].includes(ctx.method) || ctx.path.startsWith("/webhooks/")) return;
  const sent = String(ctx.req.headers["x-csrf-token"] ?? ctx.body._csrf ?? "");
  if (!cookie || !sent || !safeEqual(sent, cookie)) throw new HttpError(403, "Your session form expired. Please go back, refresh the page and try again.");
}

function readFlash(ctx: Context) {
  const raw = ctx.cookies[ctx.cookieName("kuhu_flash")];
  if (!raw) return;
  try { ctx.flash = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")); } catch { /* ignore */ }
  ctx.clearCookie(ctx.cookieName("kuhu_flash"));
}

export function errorPage(ctx: Context, status: number, message: string) {
  if (ctx.sent) return;
  if (ctx.isJson) return ctx.json({ error: message }, status);
  if (ctx.app === "erp") return ctx.html(erpErrorPage(ctx, status, message), status);
  const titles: Record<number, string> = { 401: "Please enter KUHU", 403: "This space is reserved", 404: "We couldn't find that page", 405: "Not allowed", 413: "That was too large", 429: "A little too quickly", 500: "Something went quiet" };
  ctx.html(publicPage(ctx, { title: titles[status] ?? "Error", noindex: true }, html`${hero(String(status), titles[status] ?? "Something went wrong", message, html`<a class="btn" href="/">Return home</a>${ctx.user ? html`<a class="btn" href="/home">My KUHU</a>` : html`<a class="btn" href="/enter">Enter KUHU</a>`}`)}`), status);
}

/**
 * Two applications share one codebase and database but run on separate origins:
 * - "site": the public website and the member area;
 * - "erp":  the staff command center / ERP, with its own sign-in and session cookies.
 * Neither serves the other's routes.
 */
export function createApp(mode: "site" | "erp" = "site") {
  const router = new Router();
  if (mode === "site") {
    registerPublic(router);
    registerAuth(router);
    registerCheckout(router);
    registerMember(router);
    registerCommunity(router);
    registerMemberCommerce(router);
    registerAccount(router);
    registerApi(router);
    registerPreview(router);
    if (config.devTools) registerDev(router);
  } else {
    registerErp(router);
    registerAdmin(router);
  }
  if (config.devTools) registerDevLogin(router);

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const ctx = new Context(req, res);
    ctx.app = mode;
    securityHeaders(res, ctx.path);
    if (mode === "erp") res.setHeader("X-Robots-Tag", "noindex, nofollow");
    try {
      if (ctx.path.startsWith("/static/")) return serveStatic(ctx);
      if (ctx.path.startsWith("/media/")) return serveMedia(ctx);
      if (mode === "site" && LEGACY[ctx.path]) return ctx.redirect(LEGACY[ctx.path], 301);
      if (!config.isTest && !hit(`ip:${ctx.ip}`, config.isProd ? 600 : 20_000, 60_000).ok) throw new HttpError(429, "Too many requests. Please slow down.");
      await parseBody(ctx);
      loadAuth(ctx);
      csrfCheck(ctx);
      readFlash(ctx);
      const handled = await router.dispatch(ctx);
      if (!handled) {
        if (mode === "erp") throw new HttpError(404, "There's nothing at this address in the KUHU ERP.");
        const r = findRedirect(ctx.path);
        if (r) return ctx.redirect(r.to_path, r.status_code);
        throw new HttpError(404, "The page may have moved, or it may be reserved for members.");
      }
    } catch (e) {
      if (e instanceof HttpError) return errorPage(ctx, e.status, e.message);
      console.error(`[error] ${ctx.method} ${ctx.path}`, e);
      if (!ctx.sent) errorPage(ctx, 500, "Please try again in a moment. If it keeps happening, contact KUHU care.");
      else if (!res.writableEnded) res.end();
    }
  };
}
