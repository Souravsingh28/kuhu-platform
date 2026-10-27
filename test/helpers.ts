/** Boots an isolated in-memory KUHU server for a test file and provides a cookie-aware client. */
process.env.NODE_ENV = "test";
process.env.KUHU_SKIP_DOTENV = "1";
process.env.DATABASE_FILE = ":memory:";
process.env.UPLOAD_DIR = process.env.UPLOAD_DIR ?? `${process.env.TEMP ?? "/tmp"}/kuhu-test-uploads`;

export const DEMO = "kuhu-member-2026";
export const ADMIN_PW = "kuhu-admin-2026";

export async function boot() {
  const { startServer, runJobs } = await import("../src/server.ts");
  const srv = await startServer(0);
  const base = `http://127.0.0.1:${srv.port}`;
  const erpBase = `http://127.0.0.1:${srv.erpPort}`;
  return { ...srv, base, erpBase, runJobs };
}

export class Client {
  base: string;
  jar = new Map<string, string>();
  erp = false;
  constructor(base: string, erp = false) { this.base = base; this.erp = erp; }
  cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "); }
  private store(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      if (/Max-Age=0/i.test(c)) this.jar.delete(kv.slice(0, i)); else this.jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
  }
  get csrf() { return decodeURIComponent(this.jar.get("kuhu_csrf") ?? this.jar.get("kuhu_erp_csrf") ?? ""); }
  async get(path: string, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + path, { redirect: "manual", headers: { cookie: this.cookie(), ...headers } });
    this.store(res);
    return { status: res.status, location: res.headers.get("location") ?? "", text: await res.text() };
  }
  async post(path: string, data: Record<string, string | string[]> = {}, headers: Record<string, string> = {}) {
    if (!this.jar.has("kuhu_csrf") && !this.jar.has("kuhu_erp_csrf")) await this.get(this.erp ? "/login" : "/enter");
    const body = new URLSearchParams();
    body.set("_csrf", this.csrf);
    for (const [k, v] of Object.entries(data)) for (const x of Array.isArray(v) ? v : [v]) body.append(k, x);
    const res = await fetch(this.base + path, { method: "POST", redirect: "manual", body, headers: { cookie: this.cookie(), "content-type": "application/x-www-form-urlencoded", ...headers } });
    this.store(res);
    return { status: res.status, location: res.headers.get("location") ?? "", text: await res.text() };
  }
  async json(path: string) {
    const r = await this.get(path, { accept: "application/json" });
    return { status: r.status, body: r.text ? JSON.parse(r.text) : null };
  }
  async login(email: string, password = DEMO) {
    (await import("../src/lib/ratelimit.ts")).resetRateLimits(); // tests sign in far more often than people do
    await this.get("/enter");
    const r = await this.post("/enter", { email, password });
    if (r.status !== 303 || r.location.includes("/enter")) throw new Error(`login failed for ${email}: ${r.status} ${r.location}`);
    return this;
  }
  /** Signs in to the separate staff ERP (its own origin and session cookies). */
  async loginStaff(email: string, password = DEMO) {
    (await import("../src/lib/ratelimit.ts")).resetRateLimits();
    await this.get("/login");
    const r = await this.post("/login", { email, password, next: "/admin" });
    if (r.status !== 303 || r.location.includes("/login")) throw new Error(`ERP login failed for ${email}: ${r.status} ${r.location}`);
    return this;
  }
  /** Opens an authenticated websocket and collects messages. */
  async socket() {
    const ws = new WebSocket(this.base.replace("http", "ws") + "/ws", { headers: { cookie: this.cookie() } } as unknown as string[]);
    const inbox: Record<string, unknown>[] = [];
    const waiters: { pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }[] = [];
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(String(e.data));
      inbox.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    });
    await new Promise<void>((res, rej) => { ws.addEventListener("open", () => res()); ws.addEventListener("error", () => rej(new Error("socket error"))); });
    const next = (pred: (m: Record<string, unknown>) => boolean, ms = 3000) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const hit = inbox.find(pred);
      if (hit) { inbox.splice(inbox.indexOf(hit), 1); return resolve(hit); }
      const w = { pred, resolve: (m: Record<string, unknown>) => { clearTimeout(t); inbox.splice(inbox.indexOf(m), 1); resolve(m); } };
      const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error("timed out waiting for socket message")); }, ms);
      waiters.push(w);
    });
    await next((m) => m.t === "hello");
    return { ws, send: (m: Record<string, unknown>) => ws.send(JSON.stringify(m)), next, close: () => ws.close() };
  }
}

/** Creates a verified account through the real sign-up + email-verification flow. */
export async function signUp(base: string, email: string, password = "a-long-password-1") {
  const c = new Client(base);
  await c.get("/join");
  const r = await c.post("/join", { name: "Test Member", email, password, terms: "1", next: "/membership" });
  if (r.status !== 303) throw new Error(`sign-up failed: ${r.status}`);
  const { all } = await import("../src/db/index.ts");
  const mail = all<{ body_text: string }>("SELECT body_text FROM email_outbox WHERE to_email = ? ORDER BY created_at DESC", email)[0];
  const link = mail.body_text.match(/\/verify-email\/[^\s?]+/)![0];
  await c.get(link);
  return c;
}

/** Buys a plan through checkout → sandbox gateway → signed webhook. Returns the checkout id. */
export async function buy(c: Client, plan: string, outcome: "success" | "fail" = "success", interval = "month") {
  const start = await c.post(`/checkout/${plan}`, { interval });
  if (!start.location.startsWith("/mock-gateway/pay/")) throw new Error(`unexpected checkout redirect ${start.status} ${start.location}`);
  const id = start.location.split("/").pop()!;
  await c.post(start.location, { method: "upi", outcome });
  return id;
}
