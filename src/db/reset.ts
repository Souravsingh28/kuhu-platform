import { existsSync, rmSync } from "node:fs";
import { config } from "../config.ts";

if (config.isProd) {
  console.error("Refusing to reset the database in production.");
  process.exit(1);
}
for (const suffix of ["", "-wal", "-shm"]) {
  const f = config.dbFile + suffix;
  if (existsSync(f)) rmSync(f);
}
if (config.uploadDir !== ":memory:" && existsSync(config.uploadDir)) rmSync(config.uploadDir, { recursive: true, force: true });
const { seedIfEmpty } = await import("./seed.ts");
const r = seedIfEmpty();
console.log(`Database reset. Super admin: admin@kuhu.local / ${r?.adminPassword}`);
