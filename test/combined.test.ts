/** One-port cloud mode: website at /, staff ERP under /erp, both from a single server. */
import "./combined-env.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { ADMIN_PW, boot, Client } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof boot>>;
before(async () => { srv = await boot(); });
after(async () => { await srv.close(); });

test("website and ERP share one port, with the ERP under /erp", async () => {
  assert.equal(srv.port, srv.erpPort);
  const site = new Client(srv.base);
  assert.equal((await site.get("/membership")).status, 200);
  assert.equal((await site.get("/admin")).status, 404, "no ERP routes on the website paths");

  const erp = new Client(`${srv.base}/erp`, true);
  const login = await erp.get("/login");
  assert.equal(login.status, 200);
  assert.ok(login.text.includes('action="/erp/login"'), "form actions carry the /erp prefix");
  assert.ok(login.text.includes('href="/erp/static/erp.css"'), "assets carry the /erp prefix");
  assert.ok(login.text.includes('<meta name="app-base" content="/erp">'));

  const guest = await erp.get("/admin");
  assert.equal(guest.status, 303);
  assert.match(guest.location, /^\/erp\/login\?next=/, "redirects stay inside /erp");

  await erp.loginStaff("admin@kuhu.local", ADMIN_PW);
  const dash = await erp.get("/admin");
  assert.equal(dash.status, 200);
  assert.ok(dash.text.includes('href="/erp/admin/members"'), "navigation links are prefixed");
  assert.ok(!/href="\/admin\//.test(dash.text), "no unprefixed ERP links remain");
  assert.equal((await new Client(srv.base).get("/erp/static/erp.css")).status, 200);
  assert.equal((await erp.get("/admin/api/media")).status, 200, "gallery API works under the prefix");
});
