import { createServer, type Server } from "node:http";
import { config, runtime, settleRuntime } from "./config.ts";
import { closeDb, openDb } from "./db/index.ts";
import { seedIfEmpty } from "./db/seed.ts";
import { createApp } from "./app.ts";
import { combinedHandler } from "./combined.ts";
import { attachRealtime } from "./realtime/hub.ts";
import { runSubscriptionLifecycle } from "./domain/subscriptions.ts";
import { expireCheckouts, runMockMandates } from "./domain/payments.ts";
import { publishScheduled } from "./domain/content.ts";
import { sendEventReminders } from "./domain/events.ts";
import { ensureAccounts, syncLedgerToBooks } from "./domain/accounting.ts";
import { syncRoles } from "./domain/permissions.ts";

/** Background jobs: renewals/expiry, abandoned checkouts, scheduled publishing, reminders. */
export async function runJobs() {
  for (const job of [runSubscriptionLifecycle, expireCheckouts, publishScheduled, sendEventReminders, syncLedgerToBooks]) {
    try { job(); } catch (e) { console.error(`[job] ${job.name} failed`, e); }
  }
  if (config.paymentProvider === "mock") await runMockMandates().catch((e) => console.error("[job] mandates failed", e));
}

const listen = (server: Server, port: number) =>
  new Promise<number>((resolve) => server.listen(port, config.host, () => {
    const addr = server.address();
    resolve(typeof addr === "object" && addr ? addr.port : port);
  }));

/**
 * split    (default): website on PORT, staff ERP on ERP_PORT — two origins.
 * combined (cloud):   one port; the ERP answers on ERP_HOST or under ERP_PATH (default /erp).
 */
export async function startServer(port = config.port) {
  openDb();
  const seeded = seedIfEmpty();
  syncRoles();
  ensureAccounts();

  let server: Server, erp: Server, sitePort: number, erpPort: number;
  if (config.appMode === "combined") {
    server = createServer(combinedHandler(createApp("site"), createApp("erp")));
    erp = server;
    attachRealtime(server);
    sitePort = erpPort = await listen(server, port);
  } else {
    server = createServer(createApp("site"));
    attachRealtime(server);
    sitePort = await listen(server, port);
    erp = createServer(createApp("erp"));
    erpPort = await listen(erp, port === 0 ? 0 : config.erpPort);
  }
  settleRuntime(sitePort, erpPort);

  const timer = setInterval(() => void runJobs(), 30_000);
  timer.unref();
  if (seeded && !config.isTest) {
    // Passwords supplied by the host's environment are not echoed into its logs.
    const shown = (fromEnv: string, generated: string, name: string) => fromEnv ? `(${name})` : generated;
    console.log(`Seeded demo data. Super admin: admin@kuhu.local / ${shown(config.seedAdminPassword, seeded.adminPassword, "SEED_ADMIN_PASSWORD")}`
      + ` · other demo accounts: ${shown(config.seedDemoPassword, seeded.demoPassword, "SEED_DEMO_PASSWORD")}`);
  }
  if (!config.isTest) console.log(`KUHU website & member area: ${runtime.baseUrl}\nKUHU ERP (staff):            ${runtime.erpUrl}`);
  const closeOne = (s: Server) => new Promise<void>((r) => { s.closeAllConnections?.(); s.close(() => r()); });
  return {
    server, erp, port: sitePort, erpPort,
    close: async () => { clearInterval(timer); await Promise.all(server === erp ? [closeOne(server)] : [closeOne(server), closeOne(erp)]); },
  };
}

if (process.argv[1]?.endsWith("server.ts")) {
  const app = await startServer();
  // Cloud hosts stop the old container with SIGTERM on every deploy: finish requests and close SQLite cleanly.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      setTimeout(() => process.exit(0), 8_000).unref();
      void app.close().finally(() => { closeDb(); process.exit(0); });
    });
  }
}
