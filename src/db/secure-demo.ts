/**
 * Replaces the well-known development passwords on the seeded @kuhu.local accounts before the
 * platform is exposed publicly, and signs those accounts out everywhere.
 * Usage: KUHU_ADMIN_PASSWORD=... KUHU_DEMO_PASSWORD=... node src/db/secure-demo.ts
 */
import { all, openDb, run } from "./index.ts";
import { hashPassword, passwordProblem } from "../lib/security.ts";
import { clock } from "../lib/clock.ts";

const adminPassword = process.env.KUHU_ADMIN_PASSWORD ?? "";
const demoPassword = process.env.KUHU_DEMO_PASSWORD ?? "";
for (const [name, pw] of [["KUHU_ADMIN_PASSWORD", adminPassword], ["KUHU_DEMO_PASSWORD", demoPassword]]) {
  const problem = passwordProblem(pw);
  if (problem) { console.error(`${name}: ${problem}`); process.exit(1); }
}

openDb();
const accounts = all<{ id: string; email: string }>("SELECT id, email FROM users WHERE email LIKE '%@kuhu.local' AND status != 'erased'");
for (const a of accounts) {
  run("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hashPassword(a.email === "admin@kuhu.local" ? adminPassword : demoPassword), clock.iso(), a.id);
  run("UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", clock.iso(), a.id);
}
console.log(`Secured ${accounts.length} demo accounts.`);
