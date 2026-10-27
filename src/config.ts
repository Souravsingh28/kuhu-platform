import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const envFile = resolve(ROOT, ".env");
if (existsSync(envFile) && !process.env.KUHU_SKIP_DOTENV) process.loadEnvFile(envFile);

const env = process.env;
const isProd = env.NODE_ENV === "production";

if (isProd && !env.APP_SECRET) throw new Error("APP_SECRET must be set in production.");

const pathOrMemory = (value: string | undefined, fallback: string) =>
  value === ":memory:" ? ":memory:" : resolve(ROOT, value || fallback);

export const config = {
  env: env.NODE_ENV ?? "development",
  isProd,
  isTest: env.NODE_ENV === "test",
  port: Number(env.PORT ?? 3000),
  /** The staff ERP / command center runs on its own origin (separate port or host). */
  erpPort: Number(env.ERP_PORT ?? (env.PORT === "0" ? 0 : Number(env.PORT ?? 3000) + 1)),
  host: env.HOST || "127.0.0.1",
  dbFile: pathOrMemory(env.DATABASE_FILE, "data/kuhu.db"),
  uploadDir: pathOrMemory(env.UPLOAD_DIR, "data/uploads"),
  appSecret: env.APP_SECRET || "dev-only-insecure-secret-change-me",
  paymentProvider: (env.PAYMENT_PROVIDER || "mock") as "mock" | "razorpay",
  mockWebhookSecret: env.MOCK_WEBHOOK_SECRET || "mock_whsec_dev",
  razorpay: {
    keyId: env.RAZORPAY_KEY_ID ?? "",
    keySecret: env.RAZORPAY_KEY_SECRET ?? "",
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET ?? "",
  },
  staffMfaRequired: isProd || env.STAFF_MFA_REQUIRED === "true",
  devTools: !isProd && env.DEV_TOOLS !== "false",
  secureCookies: isProd,
  sessionDays: 30,
  seedAdminPassword: env.SEED_ADMIN_PASSWORD ?? "",
  seedDemoPassword: env.SEED_DEMO_PASSWORD ?? "",
  /** Public demo: production security, but sandbox payments and instant email verification (no mail provider). */
  demoMode: env.DEMO_MODE === "true",
  /** Behind a reverse proxy or tunnel: take the visitor's IP from CF-Connecting-IP / X-Forwarded-For. */
  trustProxy: env.TRUST_PROXY === "true",
  /** "split" = website and ERP on two ports (local default); "combined" = one port, for cloud hosts. */
  appMode: (env.APP_MODE === "combined" ? "combined" : "split") as "split" | "combined",
  /** Combined mode: serve the ERP on its own hostname (e.g. erp.kuhu.com) when one is pointed at the service… */
  erpHost: (env.ERP_HOST ?? "").trim().toLowerCase(),
  /** …otherwise under this path on the main address. */
  erpPath: (env.ERP_PATH || "/erp").replace(/\/+$/, ""),
};

/** Public address supplied automatically by common hosts (Render, Railway, Fly.io). */
export const platformUrl = env.RENDER_EXTERNAL_URL
  || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : "")
  || (env.FLY_APP_NAME ? `https://${env.FLY_APP_NAME}.fly.dev` : "");

const combined = config.appMode === "combined";
const siteBase = env.BASE_URL || platformUrl || `http://localhost:${config.port}`;
const erpBase = (site: string, erpPort: number) => env.ERP_BASE_URL
  || (combined ? (config.erpHost ? `https://${config.erpHost}` : `${site}${config.erpPath}`) : `http://localhost:${erpPort}`);

/** Values only known once the server is listening (actual port when PORT=0 in tests). */
export const runtime = {
  baseUrl: siteBase,
  internalUrl: `http://127.0.0.1:${config.port}`,
  erpUrl: erpBase(siteBase, config.erpPort),
  /** Combined mode without an ERP hostname: the ERP lives under this path prefix (e.g. /erp). */
  erpPathPrefix: combined && !config.erpHost ? config.erpPath : "",
};

/** Recomputes public addresses once the real listening ports are known. */
export function settleRuntime(sitePort: number, erpPort: number) {
  runtime.internalUrl = `http://127.0.0.1:${sitePort}`;
  if (!env.BASE_URL && !platformUrl) runtime.baseUrl = `http://localhost:${sitePort}`;
  runtime.erpUrl = erpBase(runtime.baseUrl, erpPort);
}

/** Absolute link to the member/public site (used from the ERP). */
export const siteUrl = (path = "/") => `${runtime.baseUrl}${path}`;
/** Absolute link into the staff ERP (used in emails and notifications). */
export const erpUrl = (path = "/") => `${runtime.erpUrl}${path}`;
