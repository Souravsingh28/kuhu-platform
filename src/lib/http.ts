import type { IncomingMessage, ServerResponse } from "node:http";
import { config } from "../config.ts";
import { SafeHtml } from "./html.ts";
import { parseMultipart, type UploadedFile } from "./multipart.ts";

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface AuthUser {
  id: string;
  email: string;
  emailVerified: boolean;
  status: string;
  displayName: string;
  avatar: string;
  onboarded: boolean;
  roles: string[];
  caps: Set<string>;
  isStaff: boolean;
  mfaEnabled: boolean;
  photo: string | null;
}

export interface SessionInfo { id: string; mfaVerified: boolean; }
export interface Flash { type: "info" | "error" | "success"; message: string; }

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore malformed */ }
  }
  return out;
}

/** Only allow same-site relative redirects (prevents open redirects through ?next=). */
export function safeNext(next: unknown, fallback = "/home"): string {
  const s = String(next ?? "");
  return /^\/(?![/\\])[\w\-./?=&%#]*$/.test(s) ? s : fallback;
}

export class Context {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  url: URL;
  path: string;
  query: URLSearchParams;
  params: Record<string, string> = {};
  cookies: Record<string, string>;
  ip: string;
  body: Record<string, unknown> = {};
  rawBody: Buffer = Buffer.alloc(0);
  files: UploadedFile[] = [];
  user: AuthUser | null = null;
  session: SessionInfo | null = null;
  csrfToken = "";
  flash: Flash | null = null;
  sent = false;
  state: Record<string, unknown> = {};
  /** Which application served this request: the member site or the staff ERP. */
  app: "site" | "erp" = "site";
  private outCookies: string[] = [];

  /** The ERP keeps its own session, CSRF and flash cookies, separate from the member site. */
  cookieName(base: "kuhu_sid" | "kuhu_csrf" | "kuhu_flash") {
    return this.app === "erp" ? base.replace("kuhu_", "kuhu_erp_") : base;
  }

  constructor(req: IncomingMessage, res: ServerResponse) {
    this.req = req;
    this.res = res;
    this.method = (req.method ?? "GET").toUpperCase();
    this.url = new URL(req.url ?? "/", "http://localhost");
    this.path = decodeURIComponent(this.url.pathname).replace(/\/{2,}/g, "/");
    this.query = this.url.searchParams;
    this.cookies = parseCookies(req.headers.cookie);
    const forwarded = config.trustProxy ? String(req.headers["cf-connecting-ip"] ?? req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "";
    this.ip = forwarded || req.socket.remoteAddress || "unknown";
  }

  get isJson() {
    return (this.req.headers.accept ?? "").includes("application/json") || this.path.startsWith("/api/") || this.path.startsWith("/admin/api/");
  }

  setCookie(name: string, value: string, opts: { maxAgeSec?: number; httpOnly?: boolean } = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "SameSite=Lax"];
    if (opts.httpOnly !== false) parts.push("HttpOnly");
    if (opts.maxAgeSec !== undefined) parts.push(`Max-Age=${opts.maxAgeSec}`);
    if (config.secureCookies) parts.push("Secure");
    this.outCookies.push(parts.join("; "));
  }
  clearCookie(name: string) { this.setCookie(name, "", { maxAgeSec: 0 }); }

  setFlash(message: string, type: Flash["type"] = "success") {
    this.setCookie(this.cookieName("kuhu_flash"), Buffer.from(JSON.stringify({ type, message })).toString("base64url"), { maxAgeSec: 60 });
  }

  send(status: number, body: string | Buffer, contentType: string, headers: Record<string, string> = {}) {
    if (this.sent) return;
    this.sent = true;
    if (this.outCookies.length) this.res.setHeader("Set-Cookie", this.outCookies);
    this.res.writeHead(status, { "Content-Type": contentType, ...headers });
    this.res.end(this.method === "HEAD" ? undefined : body);
  }

  html(body: SafeHtml | string, status = 200) {
    this.send(status, String(body), "text/html; charset=utf-8", { "Cache-Control": "no-store" });
  }

  json(data: unknown, status = 200) {
    this.send(status, JSON.stringify(data), "application/json; charset=utf-8", { "Cache-Control": "no-store" });
  }

  text(body: string, status = 200, type = "text/plain; charset=utf-8") { this.send(status, body, type); }

  redirect(location: string, status = 303) {
    this.send(status, "", "text/plain", { Location: location });
  }

  // --- typed body helpers ---
  str(key: string, max = 20_000): string {
    const v = this.body[key];
    const s = Array.isArray(v) ? String(v[0] ?? "") : String(v ?? "");
    return s.trim().slice(0, max);
  }
  arr(key: string): string[] {
    const v = this.body[key] ?? this.body[`${key}[]`];
    if (v === undefined || v === "") return [];
    return (Array.isArray(v) ? v : [v]).map(String);
  }
  bool(key: string): boolean { const v = this.str(key); return v === "1" || v === "on" || v === "true"; }
  int(key: string, fallback = 0): number { const n = parseInt(this.str(key), 10); return Number.isFinite(n) ? n : fallback; }
  intOrNull(key: string): number | null { const s = this.str(key); if (s === "") return null; const n = parseInt(s, 10); return Number.isFinite(n) ? n : null; }
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "Request body too large.");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function parseUrlEncoded(s: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of new URLSearchParams(s)) {
    const key = k.endsWith("[]") ? k.slice(0, -2) : k;
    const prev = out[key];
    if (prev === undefined) out[key] = k.endsWith("[]") ? [v] : v;
    else out[key] = Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

export async function parseBody(ctx: Context) {
  if (ctx.method === "GET" || ctx.method === "HEAD") return;
  const type = (ctx.req.headers["content-type"] ?? "").toLowerCase();
  const isMultipart = type.startsWith("multipart/form-data");
  ctx.rawBody = await readBody(ctx.req, isMultipart ? 8 * 1024 * 1024 : 1024 * 1024);
  if (type.startsWith("application/x-www-form-urlencoded")) ctx.body = parseUrlEncoded(ctx.rawBody.toString("utf8"));
  else if (type.startsWith("application/json")) {
    try { ctx.body = ctx.rawBody.length ? JSON.parse(ctx.rawBody.toString("utf8")) : {}; }
    catch { throw new HttpError(400, "Invalid JSON body."); }
    if (typeof ctx.body !== "object" || ctx.body === null) ctx.body = {};
  } else if (isMultipart) {
    const { fields, files } = parseMultipart(ctx.rawBody, ctx.req.headers["content-type"] ?? "");
    ctx.body = fields;
    ctx.files = files;
  }
}

export type Handler = (ctx: Context) => unknown;

interface Route { method: string; re: RegExp; keys: string[]; handlers: Handler[] }

export class Router {
  private routes: Route[] = [];

  on(method: string, path: string, ...handlers: Handler[]) {
    const keys: string[] = [];
    const pattern = path.replace(/[.]/g, "\\.").replace(/:(\w+)/g, (_m, k: string) => { keys.push(k); return "([^/]+)"; });
    this.routes.push({ method, re: new RegExp(`^${pattern}/?$`), keys, handlers });
    return this;
  }
  get(path: string, ...h: Handler[]) { return this.on("GET", path, ...h); }
  post(path: string, ...h: Handler[]) { return this.on("POST", path, ...h); }

  /** Runs the matching route. Returns false when nothing matched the path. */
  async dispatch(ctx: Context): Promise<boolean> {
    const method = ctx.method === "HEAD" ? "GET" : ctx.method;
    let pathMatched = false;
    for (const route of this.routes) {
      const m = route.re.exec(ctx.path);
      if (!m) continue;
      pathMatched = true;
      if (route.method !== method) continue;
      ctx.params = {};
      route.keys.forEach((k, i) => { ctx.params[k] = m[i + 1]; });
      for (const h of route.handlers) {
        await h(ctx);
        if (ctx.sent) return true;
      }
      if (!ctx.sent) throw new Error(`Route ${route.method} ${route.re} produced no response`);
      return true;
    }
    if (pathMatched) throw new HttpError(405, "Method not allowed.");
    return false;
  }
}
