/**
 * Blueprint §17 launch gate and §18 acceptance criteria, exercised end-to-end over HTTP,
 * signed webhooks and real websockets against an in-memory database.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_PW, boot, buy, Client, signUp } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof boot>>;
let db: typeof import("../src/db/index.ts");
let clockMod: typeof import("../src/lib/clock.ts");
let payments: typeof import("../src/domain/payments.ts");

before(async () => {
  srv = await boot();
  db = await import("../src/db/index.ts");
  clockMod = await import("../src/lib/clock.ts");
  payments = await import("../src/domain/payments.ts");
});
after(async () => { await srv.close(); });

/** A staff client on the ERP origin. */
const staff = (email: string, pw = "kuhu-member-2026") => new Client(srv.erpBase, true).loginStaff(email, pw);
const subsOf = (email: string) => db.all<{ id: string; status: string; current_period_end: string; plan_id: string }>("SELECT s.* FROM subscriptions s JOIN users u ON u.id = s.user_id WHERE u.email = ?", email);
const entitlements = async (c: Client) => (await c.json("/api/me/entitlements")).body as { membership: { planSlug: string; accessThrough: string } | null; features: Record<string, unknown> };

describe("§18 access control", () => {
  test("a guest cannot reach member APIs or pages by typing a URL", async () => {
    const g = new Client(srv.base);
    assert.equal((await g.json("/api/me/entitlements")).status, 401);
    assert.equal((await g.json("/api/me")).status, 401);
    for (const p of ["/home", "/rooms/welcome-lounge", "/feed", "/calendar", "/library/seven-minute-grounding", "/account/membership"]) {
      const r = await g.get(p);
      assert.equal(r.status, 303, p);
      assert.match(r.location, /^\/enter\?next=/, p);
    }
    const erpGuest = await new Client(srv.erpBase, true).get("/admin/finance");
    assert.equal(erpGuest.status, 303);
    assert.match(erpGuest.location, /^\/login\?next=/, "the ERP sends guests to staff sign-in");
    const members = await g.get("/journal/living-inside-a-season-of-change");
    assert.ok(members.text.includes("Continue reading with KUHU"), "members-only piece shows only a teaser");
    assert.ok(!members.text.includes("Write down what has ended"), "members-only body is not leaked");
  });

  test("a Circle member cannot read Plus room history — over HTTP or websocket", async () => {
    const circle = await new Client(srv.base).login("circle@kuhu.local");
    const r = await circle.get("/rooms/art-studio");
    assert.equal(r.status, 403);
    assert.ok(!r.text.includes("msg-text"));
    const json = await circle.json("/api/me/entitlements");
    assert.equal((json.body.features as Record<string, unknown>).chat, undefined);
    const sock = await circle.socket();
    sock.send({ t: "join", room: "welcome-lounge" });
    const denied = await sock.next((m) => m.t === "error");
    assert.equal(denied.code, "forbidden");
    sock.send({ t: "history", room: "art-studio" });
    assert.equal((await sock.next((m) => m.t === "error")).code, "forbidden");
    sock.close();

    const plus = await new Client(srv.base).login("plus@kuhu.local");
    assert.equal((await plus.get("/rooms/art-studio")).status, 200);
    const ps = await plus.socket();
    ps.send({ t: "join", room: "signature-lounge" });
    assert.equal((await ps.next((m) => m.t === "error")).code, "forbidden", "Plus cannot enter the Signature lounge");
    ps.close();
  });

  test("roles and entitlements are orthogonal", async () => {
    const modSite = await new Client(srv.base).login("moderator@kuhu.local");
    assert.equal((await modSite.json("/api/me/entitlements")).body.membership, null, "moderator is not a paid member");
    const mod = await staff("moderator@kuhu.local");
    assert.equal((await mod.get("/admin/finance/payments")).status, 403);
    assert.equal((await mod.get("/admin/moderation")).status, 200);
    const sig = new Client(srv.erpBase, true);
    await sig.get("/login");
    const refused = await sig.post("/login", { email: "signature@kuhu.local", password: "kuhu-member-2026" });
    assert.match(refused.location, /^\/login/, "a Signature member cannot sign in to the ERP");
    assert.equal((await sig.get("/admin/moderation")).status, 303);
  });

  test("the ERP is a separate application with its own session", async () => {
    const site = await new Client(srv.base).login("admin@kuhu.local", ADMIN_PW);
    assert.equal((await site.get("/admin")).status, 404, "the member site has no admin area");
    assert.equal((await site.get("/admin/finance")).status, 404);
    const home = await site.get("/home");
    assert.ok(!home.text.includes("Command Center") && !home.text.includes(srv.erpBase), "no ERP links inside the site");
    const erp = new Client(srv.erpBase, true);
    for (const [k, v] of site.jar) erp.jar.set(k, v); // same browser, different origin
    assert.equal((await erp.get("/admin")).location.startsWith("/login"), true, "a member-site session does not open the ERP");
    assert.equal((await erp.get("/membership")).status, 404, "the ERP does not serve the website");
    const signedIn = await staff("admin@kuhu.local", ADMIN_PW);
    const dash = await signedIn.get("/admin");
    assert.equal(dash.status, 200);
    assert.ok(dash.text.includes("erp-sidebar") && dash.text.includes("/static/erp.css"));
    assert.ok(signedIn.jar.has("kuhu_erp_sid") && !signedIn.jar.has("kuhu_sid"), "ERP uses its own session cookie");
  });
});

describe("§17 launch gate: guest → purchase → verified payment → access → expiry → renewal", () => {
  test("full lifecycle with idempotent webhooks", async () => {
    const email = "gate@example.com";
    const c = await signUp(srv.base, email);
    assert.equal((await entitlements(c)).membership, null);

    // failed payment grants nothing
    const failed = await buy(c, "plus", "fail");
    assert.equal(payments.getCheckout(failed)!.status, "failed");
    assert.equal((await entitlements(c)).membership, null);

    // successful payment → activation only via signed webhook
    const cs = await buy(c, "plus");
    const ent = await entitlements(c);
    assert.equal(ent.membership?.planSlug, "plus");
    assert.ok("chat" in ent.features);
    assert.equal(subsOf(email).length, 1);
    assert.equal(db.scalar("SELECT COUNT(*) FROM invoices i JOIN users u ON u.id = i.user_id WHERE u.email = ?", email), 1);

    // duplicate delivery of the same captured event, and a re-sent capture with a new event id
    const payment = db.one<{ provider_payment_id: string; amount: number }>("SELECT p.* FROM payments p JOIN users u ON u.id = p.user_id WHERE u.email = ?", email)!;
    await payments.deliverMockEvent("payment.captured", { checkout_id: cs, payment_id: payment.provider_payment_id, amount: payment.amount, currency: "INR" }, { duplicate: true });
    assert.equal(subsOf(email).length, 1, "no duplicate membership");
    assert.equal(db.scalar("SELECT COUNT(*) FROM invoices i JOIN users u ON u.id = i.user_id WHERE u.email = ?", email), 1, "no duplicate invoice");

    // onboarding then member home
    assert.equal((await c.get("/home")).location, "/onboarding");
    await c.post("/onboarding", { display_name: "Gate", rules: "1", interests: "Art" });
    assert.equal((await c.get("/home")).status, 200);

    // cancel → exact access-through date shown, benefits retained until then
    const before = (await entitlements(c)).membership!.accessThrough;
    await c.post("/account/membership/cancel");
    const page = await c.get("/account/membership");
    assert.ok(page.text.includes("Access through"));
    assert.ok(page.text.includes("Off — you won&#39;t be charged again"));
    assert.equal((await entitlements(c)).membership?.accessThrough, before);

    // resume, then let the period end with a failing mandate → past due (grace) → expired → limited state
    await c.post("/account/membership/resume");
    payments.mockMandate.outcome = "fail";
    clockMod.clock.advance(32 * clockMod.DAY);
    await srv.runJobs();
    await c.login(email, "a-long-password-1"); // 30-day sessions have lapsed: sign in again
    assert.equal(subsOf(email)[0].status, "past_due");
    assert.ok("chat" in (await entitlements(c)).features, "access continues during the grace period");
    clockMod.clock.advance(5 * clockMod.DAY);
    await srv.runJobs();
    assert.equal(subsOf(email)[0].status, "expired");
    assert.equal((await entitlements(c)).membership, null, "downgraded to the limited state");
    const home = await c.get("/home");
    assert.ok(home.text.includes("Return to KUHU"));
    assert.equal((await c.get("/rooms/welcome-lounge")).status, 403);

    // renewal by paying again restores access
    payments.mockMandate.outcome = "succeed";
    await buy(c, "plus");
    assert.equal((await entitlements(c)).membership?.planSlug, "plus");
    clockMod.clock.reset();
  });

  test("forged webhooks are rejected and grant nothing", async () => {
    const c = await signUp(srv.base, "forger@example.com");
    const start = await c.post("/checkout/signature", { interval: "month" });
    const cs = start.location.split("/").pop()!;
    const body = JSON.stringify({ id: "evt_forged", type: "payment.captured", data: { checkout_id: cs, payment_id: "pay_forged", amount: 1, currency: "INR" } });
    const res = await fetch(`${srv.base}/webhooks/payments/mock`, { method: "POST", headers: { "content-type": "application/json", "x-mock-signature": "0".repeat(64) }, body });
    assert.equal(res.status, 401);
    assert.equal((await entitlements(c)).membership, null);
  });

  test("a full refund revokes benefits; an upgrade credits unused time", async () => {
    const email = "refund@example.com";
    const c = await signUp(srv.base, email);
    await buy(c, "circle");
    const q = await c.get("/checkout/prive");
    assert.ok(q.text.includes("Credit for unused time"));
    await buy(c, "prive");
    assert.equal((await entitlements(c)).membership?.planSlug, "prive");
    assert.equal(subsOf(email).filter((s) => s.status === "active").length, 1, "previous plan replaced");

    const p = db.one<{ id: string; amount: number }>("SELECT p.id, p.amount FROM payments p JOIN users u ON u.id = p.user_id WHERE u.email = ? ORDER BY p.created_at DESC", email)!;
    const requester = await staff("support@kuhu.local");
    await requester.post(`/admin/finance/payments/${p.id}/refund`, { amount: String(p.amount / 100), reason: "Member request" });
    const refund = db.one<{ id: string }>("SELECT id FROM refunds WHERE payment_id = ?", p.id)!;
    const approver = await staff("accounts@kuhu.local");
    await approver.post(`/admin/finance/refunds/${refund.id}/approve`);
    for (let i = 0; i < 50 && db.one<{ status: string }>("SELECT status FROM refunds WHERE id = ?", refund.id)!.status !== "processed"; i++) await new Promise((r) => setTimeout(r, 40));
    assert.equal(db.one<{ status: string }>("SELECT status FROM payments WHERE id = ?", p.id)!.status, "refunded");
    assert.equal((await entitlements(c)).membership, null, "refunded membership grants nothing");
  });
});

describe("§18 sanctions, moderation & appeals", () => {
  test("a muted member cannot post from a new socket or over HTTP; a ban ends every session", async () => {
    const victim = await new Client(srv.base).login("plus@kuhu.local");
    const admin = await staff("admin@kuhu.local", ADMIN_PW);
    const uid = db.one<{ id: string }>("SELECT id FROM users WHERE email = 'plus@kuhu.local'")!.id;
    await admin.post(`/admin/members/${uid}/sanction`, { type: "mute", minutes: "30", reason: "Cooling off" });

    const s1 = await victim.socket();
    s1.send({ t: "send", room: "welcome-lounge", body: "hello?", clientId: "a" });
    const ack = await s1.next((m) => m.t === "ack");
    assert.equal(ack.ok, false);
    assert.equal(ack.code, "sanctioned");
    const other = await new Client(srv.base).login("plus@kuhu.local"); // second device
    const s2 = await other.socket();
    s2.send({ t: "send", room: "welcome-lounge", body: "from another device", clientId: "b" });
    assert.equal((await s2.next((m) => m.t === "ack")).code, "sanctioned");
    const http = await other.post("/rooms/welcome-lounge/messages", { body: "via form" }, { accept: "application/json" });
    assert.equal(http.status, 422);
    s1.close(); s2.close();

    await admin.post(`/admin/members/${uid}/sanction`, { type: "ban", reason: "Repeated harassment" });
    assert.equal((await victim.json("/api/me")).status, 401, "banned sessions are revoked");
    const relog = await new Client(srv.base).post("/enter", { email: "plus@kuhu.local", password: "kuhu-member-2026" });
    assert.notEqual(relog.location, "/home");
    const sid = db.one<{ id: string }>("SELECT id FROM sanctions WHERE user_id = ? AND type = 'ban'", uid)!.id;
    await admin.post(`/admin/members/${uid}/sanctions/${sid}/revoke`);
    const mid = db.one<{ id: string }>("SELECT id FROM sanctions WHERE user_id = ? AND type = 'mute' AND revoked_at IS NULL", uid)!.id;
    await admin.post(`/admin/members/${uid}/sanctions/${mid}/revoke`);
  });

  test("blocked keyword → not delivered → appeal → overturned", async () => {
    const m = await new Client(srv.base).login("signature@kuhu.local");
    const s = await m.socket();
    s.send({ t: "join", room: "welcome-lounge" });
    await s.next((x) => x.t === "joined");
    s.send({ t: "send", room: "welcome-lounge", body: "Get free followers here", clientId: "k" });
    const ack = await s.next((x) => x.t === "ack");
    assert.equal(ack.ok, false);
    assert.equal(ack.code, "filtered");
    s.send({ t: "send", room: "welcome-lounge", body: "you absolute 1d10t", clientId: "m" });
    const masked = await s.next((x) => x.t === "ack");
    assert.equal(masked.ok, true);
    assert.ok(!String((masked.message as { body: string }).body).includes("1d10t"));
    s.close();

    await m.post("/appeals", { moderation_event_id: String(ack.moderationEventId), body: "I was quoting a spam message to warn others." });
    const appeal = db.one<{ id: string }>("SELECT id FROM appeals WHERE status = 'open'")!;
    const mod = await staff("moderator@kuhu.local");
    await mod.post(`/admin/moderation/appeals/${appeal.id}`, { outcome: "overturned", note: "Fair context." });
    assert.equal(db.one<{ status: string }>("SELECT status FROM appeals WHERE id = ?", appeal.id)!.status, "overturned");
  });

  test("messages reach other members in real time", async () => {
    const a = await new Client(srv.base).login("prive@kuhu.local");
    const b = await new Client(srv.base).login("signature@kuhu.local");
    const sa = await a.socket(), sb = await b.socket();
    sa.send({ t: "join", room: "welcome-lounge" }); await sa.next((m) => m.t === "joined");
    sb.send({ t: "join", room: "welcome-lounge" }); await sb.next((m) => m.t === "joined");
    sa.send({ t: "send", room: "welcome-lounge", body: "Tea at four?", clientId: "x" });
    const got = await sb.next((m) => m.t === "message" && (m.message as { body: string }).body === "Tea at four?");
    assert.equal((got.message as { author: { name: string } }).author.name, "Kavya Iyer");
    sa.close(); sb.close();
  });
});

describe("§18 admin can change the product without a deployment", () => {
  test("create & publish a plan and a room; preview draft vs published site", async () => {
    const admin = await staff("admin@kuhu.local", ADMIN_PW);
    const created = await admin.post("/admin/plans/new", { label: "Evening Salon", slug: "evening-salon", short_copy: "Salons only.", monthly_price: "1500", annual_price: "15000", tax_rate: "18", visibility: "public", rank: "2", "m:salons": "full", "m:events": "full", "l:events": "3" });
    const planId = created.location.split("/").pop()!;
    assert.ok(!(await new Client(srv.base).get("/membership")).text.includes("Evening Salon"), "drafts are not sold");
    await admin.post(`/admin/plans/${planId}/status`, { status: "published" });
    assert.ok((await new Client(srv.base).get("/membership")).text.includes("Evening Salon"));

    const room = await admin.post("/admin/community/rooms/new", { name: "Night Owls", description: "Late conversations.", access_mode: "restricted", plans: planId, threads_enabled: "1", reactions_enabled: "1" });
    assert.equal(room.status, 303);
    assert.ok(db.one("SELECT 1 FROM rooms WHERE slug = 'night-owls'"));

    await admin.post("/admin/site/hero", { intent: "draft", badge: "Welcome", title: "A NEW HEADLINE", lead: "Draft lead", primaryLabel: "Join", primaryHref: "/membership", secondaryLabel: "Story", secondaryHref: "/story" });
    assert.ok(!(await new Client(srv.base).get("/")).text.includes("A NEW HEADLINE"), "draft not public");
    const builder = await admin.get("/admin/site");
    const pass = builder.text.match(/href="https?:\/\/[^"]*(\/preview\/[^"?]+)/)![1];
    const viewer = new Client(srv.base);
    const redeemed = await viewer.get(pass);
    assert.equal(redeemed.status, 303);
    assert.ok((await viewer.get(redeemed.location)).text.includes("A NEW HEADLINE"), "staff can preview the draft via the ERP pass");
    assert.ok(!(await new Client(srv.base).get("/?preview=1")).text.includes("A NEW HEADLINE"), "?preview=1 alone shows nothing");
    await admin.post("/admin/site/publish");
    assert.ok((await new Client(srv.base).get("/")).text.includes("A NEW HEADLINE"));
  });

  test("custom role via the capability matrix takes effect immediately", async () => {
    const admin = await staff("admin@kuhu.local", ADMIN_PW);
    await admin.post("/admin/settings/roles", { label: "Door Host" });
    const perms = db.all<{ role_key: string; capability: string }>("SELECT * FROM role_permissions WHERE role_key != 'super_admin'").map((p) => `${p.role_key}:${p.capability}`);
    await admin.post("/admin/settings/roles/matrix", { perm: [...perms, "door_host:events.checkin"] });
    await admin.post("/admin/settings/staff", { email: "prive@kuhu.local", roles: "door_host" });
    const host = await staff("prive@kuhu.local");
    assert.equal((await host.get("/admin/events/checkin")).status, 200);
    assert.equal((await host.get("/admin/members")).status, 403);
  });
});

describe("finance & HR controls", () => {
  test("expenses and payroll need a second approver and post balanced journal entries", async () => {
    const accounts = await staff("accounts@kuhu.local");
    const people = await staff("people@kuhu.local");
    const exp = db.one<{ id: string; submitted_by: string }>("SELECT id, submitted_by FROM expenses WHERE number = 'EXP-00001'")!;
    await accounts.post(`/admin/finance/expenses/${exp.id}/approve`);
    await accounts.post(`/admin/finance/expenses/${exp.id}/pay`);
    assert.equal(db.one<{ status: string }>("SELECT status FROM expenses WHERE id = ?", exp.id)!.status, "paid");

    const prep = await people.post("/admin/hr/payroll", { period: "2026-09" });
    const runId = prep.location.split("/").pop()!;
    await people.post(`/admin/hr/payroll/${runId}/advance`);
    assert.equal(db.one<{ status: string }>("SELECT status FROM payroll_runs WHERE id = ?", runId)!.status, "draft", "preparer cannot approve");
    const admin = await staff("admin@kuhu.local", ADMIN_PW);
    await admin.post(`/admin/hr/payroll/${runId}/advance`);
    await admin.post(`/admin/hr/payroll/${runId}/advance`);
    assert.equal(db.one<{ status: string }>("SELECT status FROM payroll_runs WHERE id = ?", runId)!.status, "paid");

    const unbalanced = db.all("SELECT entry_id FROM journal_lines GROUP BY entry_id HAVING SUM(debit) != SUM(credit)");
    assert.equal(unbalanced.length, 0, "every journal entry balances");
    assert.equal((await accounts.get("/admin/finance/reports?period=all")).status, 200);
  });
});

describe("§18 public site without JavaScript", () => {
  test("meaningful text and navigation render server-side", async () => {
    const r = await new Client(srv.base).get("/");
    assert.equal(r.status, 200);
    for (const s of ["Explore Membership", "Enter KUHU", "Community Circles", 'href="/membership"', 'href="/story"']) assert.ok(r.text.includes(s), s);
    assert.ok(r.text.includes("Content-Security-Policy") === false);
    const res = await fetch(srv.base + "/");
    assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
  });

  test("forms reject missing CSRF tokens", async () => {
    const res = await fetch(srv.base + "/enter", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=a@b.c&password=x" });
    assert.equal(res.status, 403);
  });
});
