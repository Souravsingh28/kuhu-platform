import { all, insert, one, run } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDate, money, parseMoney, toCsv } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { advancePayroll, decideLeave, employeeForUser, getEmployee, listDepartments, preparePayroll, requestLeave, saveEmployee, type EmployeeRow, type LeaveRow } from "../../domain/hr.ts";
import { mediaUrlById } from "../../domain/media.ts";
import { findUserByEmail } from "../../domain/users.ts";
import { mediaField } from "../../views/media.ts";
import { csrf, field, pill, postButton, stat, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap, requireStaff } from "../guards.ts";
import { adminView, attempt } from "./kit.ts";

const hrTabs = (ctx: Context, active: string) => {
  const c = ctx.user!.caps;
  const pending = one<{ n: number }>("SELECT COUNT(*) AS n FROM leave_requests WHERE status = 'requested'")?.n ?? 0;
  return tabs([
    { href: "/admin/hr", label: "Overview", active: active === "overview" },
    { href: "/admin/hr/employees", label: "People", active: active === "people" },
    { href: "/admin/hr/departments", label: "Departments", active: active === "departments" },
    { href: "/admin/hr/leave", label: "Leave", active: active === "leave", count: c.has("leave.approve") ? pending : 0 },
    ...(c.has("payroll.run") ? [{ href: "/admin/hr/payroll", label: "Payroll", active: active === "payroll" }] : []),
    { href: "/admin/hr/me", label: "My HR", active: active === "me" },
  ]);
};

const portrait = (e: { photo_media_id: string | null; full_name: string }) => {
  const url = mediaUrlById(e.photo_media_id);
  return url ? html`<img class="portrait" src="${url}" alt="">` : html`<span class="portrait initials" aria-hidden="true">${e.full_name.split(" ").map((p) => p[0]).slice(0, 2).join("")}</span>`;
};

const HR = requireCap("hr.read", "hr.write", "leave.approve", "payroll.run");

export function registerAdminHr(r: Router) {
  r.get("/admin/hr", HR, (ctx) => {
    const emps = all<EmployeeRow>("SELECT * FROM employees WHERE status != 'exited'");
    const today = clock.iso().slice(0, 10);
    const onLeave = all<{ full_name: string; end_date: string; type: string }>("SELECT e.full_name, l.end_date, l.type FROM leave_requests l JOIN employees e ON e.id = l.employee_id WHERE l.status = 'approved' AND l.start_date <= ? AND l.end_date >= ?", today, today);
    const depts = listDepartments();
    const cost = emps.reduce((s, e) => s + e.monthly_ctc, 0);
    const recent = all<EmployeeRow>("SELECT * FROM employees ORDER BY joined_on DESC LIMIT 5");
    const lastRun = one<{ period: string; net: number; status: string }>("SELECT period, net, status FROM payroll_runs ORDER BY period DESC LIMIT 1");
    adminView(ctx, "hr", "People & HR", html`${hrTabs(ctx, "overview")}
<div class="stat-grid four">${stat(emps.length, "people", { count: true })}${stat(depts.length, "departments", { count: true })}${stat(onLeave.length, "on leave today", { count: true })}${ctx.user!.caps.has("payroll.run") ? stat(money(cost), "monthly payroll cost") : stat(emps.filter((e) => e.status === "onboarding").length, "onboarding")}</div>
<div class="dash-grid">
  <section class="panel"><h2>Headcount by department</h2>${depts.length ? html`<div class="hbars">${depts.map((d) => html`<div class="hbar"><span>${d.name}</span><div><i style="--w:${Math.round((d.headcount / Math.max(1, emps.length)) * 100)}%"></i></div><strong>${d.headcount}</strong></div>`)}</div>` : html`<p class="hint">Create departments to organise your team.</p>`}</section>
  <section class="panel"><h2>Away today</h2>${onLeave.length ? html`<div class="list">${onLeave.map((l) => html`<div class="list-item"><span>${l.full_name}</span><span class="hint">${l.type} · back after ${fmtDate(l.end_date)}</span></div>`)}</div>` : html`<p class="hint">Everyone's in.</p>`}</section>
  <section class="panel"><div class="panel-head"><h2>Newest teammates</h2><a class="text-link" href="/admin/hr/employees">People →</a></div><div class="people-list">${recent.map((e) => html`<a class="person" href="/admin/hr/employees/${e.id}">${portrait(e)}<span><strong>${e.full_name}</strong><span class="hint">${e.title} · joined ${fmtDate(e.joined_on)}</span></span></a>`)}</div></section>
  ${lastRun && ctx.user!.caps.has("payroll.run") ? html`<section class="panel"><div class="panel-head"><h2>Latest payroll</h2><a class="text-link" href="/admin/hr/payroll">Payroll →</a></div><p><strong>${lastRun.period}</strong> · ${money(lastRun.net)} net · ${statusPill(lastRun.status)}</p></section>` : ""}
</div>`, { sub: "Your team, their time away and their pay — with approvals and an audit trail.", actions: ctx.user!.caps.has("hr.write") ? html`<a class="btn small primary" href="/admin/hr/employees/new">Add person</a>` : null });
  });

  r.get("/admin/hr/employees", HR, (ctx) => {
    const dept = ctx.query.get("dept") ?? "", status = ctx.query.get("status") ?? "";
    const q = (ctx.query.get("q") ?? "").trim();
    const rows = all<EmployeeRow & { dept: string | null }>(
      `SELECT e.*, d.name AS dept FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE 1 = 1 ${dept ? "AND e.department_id = ?" : ""} ${status ? "AND e.status = ?" : "AND e.status != 'exited'"} ${q ? "AND (e.full_name LIKE ? OR e.email LIKE ? OR e.code = ?)" : ""} ORDER BY e.full_name`,
      ...(dept ? [dept] : []), ...(status ? [status] : []), ...(q ? [`%${q}%`, `%${q}%`, q] : []));
    adminView(ctx, "hr", "People", html`${hrTabs(ctx, "people")}
<form class="toolbar" method="get"><div class="search-box"><input class="input" name="q" value="${q}" placeholder="Name, email or code" aria-label="Search people"></div>
  ${field({ label: "Department", name: "dept", type: "select", value: dept, options: [["", "All"], ...listDepartments().map((d) => [d.id, d.name] as [string, string])] })}
  ${field({ label: "Status", name: "status", type: "select", value: status, options: [["", "Current"], ["onboarding", "Onboarding"], ["active", "Active"], ["on_leave", "On leave"], ["exited", "Exited"]] })}<button class="btn small">Filter</button></form>
<div class="people-grid">${rows.map((e) => html`<a class="panel person-card" href="/admin/hr/employees/${e.id}" data-reveal>${portrait(e)}<strong>${e.full_name}</strong><span class="hint">${e.title || "—"}</span><span class="hint">${e.dept ?? "No department"} · ${e.code}</span>${statusPill(e.status === "on_leave" ? "pending" : e.status === "exited" ? "archived" : e.status === "onboarding" ? "in_progress" : "active", e.status.replace("_", " "))}</a>`)}</div>
${rows.length ? "" : html`<div class="empty-state">No people match.</div>`}`, { actions: ctx.user!.caps.has("hr.write") ? html`<a class="btn small primary" href="/admin/hr/employees/new">Add person</a><a class="btn small ghost" href="/admin/hr/employees.csv">Export</a>` : null });
  });

  r.get("/admin/hr/employees.csv", requireCap("hr.write"), (ctx) => {
    audit(ctx.user!.id, "hr.exported", { type: "employees" });
    ctx.send(200, toCsv([["code", "name", "email", "title", "department", "type", "status", "joined"], ...all<Record<string, string>>("SELECT e.code, e.full_name, e.email, e.title, d.name AS dept, e.employment_type, e.status, e.joined_on FROM employees e LEFT JOIN departments d ON d.id = e.department_id ORDER BY e.code").map((e) => [e.code, e.full_name, e.email, e.title, e.dept, e.employment_type, e.status, e.joined_on])]), "text/csv; charset=utf-8", { "Content-Disposition": 'attachment; filename="kuhu-people.csv"' });
  });

  r.get("/admin/hr/employees/:id", HR, (ctx) => {
    const e = ctx.params.id === "new" ? null : getEmployee(ctx.params.id);
    if (ctx.params.id !== "new" && !e) throw new HttpError(404, "Person not found.");
    const canWrite = ctx.user!.caps.has("hr.write");
    const canPay = ctx.user!.caps.has("payroll.run");
    const others = all<{ id: string; full_name: string }>("SELECT id, full_name FROM employees WHERE status != 'exited' AND id != ? ORDER BY full_name", e?.id ?? "");
    const leave = e ? all<LeaveRow>("SELECT * FROM leave_requests WHERE employee_id = ? ORDER BY start_date DESC LIMIT 20", e.id) : [];
    const slips = e && canPay ? all<{ period: string; gross: number; net: number; status: string; id: string }>("SELECT r.period, s.gross, s.net, r.status, s.id FROM payslips s JOIN payroll_runs r ON r.id = s.run_id WHERE s.employee_id = ? ORDER BY r.period DESC", e.id) : [];
    const linked = e?.user_id ? one<{ email: string }>("SELECT email FROM users WHERE id = ?", e.user_id)?.email : null;
    adminView(ctx, "hr", e ? e.full_name : "Add a person", html`${hrTabs(ctx, "people")}
${canWrite ? html`<form class="form-shell wide" method="post" action="/admin/hr/employees/${e?.id ?? "new"}">${csrf(ctx)}
  <fieldset><legend>Profile</legend><div class="form-grid">
    ${mediaField({ name: "photo_media_id", label: "Portrait", value: e?.photo_media_id, folder: "People" })}
    ${field({ label: "Full name", name: "full_name", value: e?.full_name, required: true })}${field({ label: "Work email", name: "email", type: "email", value: e?.email, required: true })}
    ${field({ label: "Phone", name: "phone", value: e?.phone })}${field({ label: "Job title", name: "title", value: e?.title })}
    ${field({ label: "Department", name: "department_id", type: "select", value: e?.department_id ?? "", options: [["", "—"], ...listDepartments().map((d) => [d.id, d.name] as [string, string])] })}
    ${field({ label: "Reports to", name: "manager_id", type: "select", value: e?.manager_id ?? "", options: [["", "—"], ...others.map((o) => [o.id, o.full_name] as [string, string])] })}
  </div></fieldset>
  <fieldset><legend>Employment</legend><div class="form-grid">
    ${field({ label: "Type", name: "employment_type", type: "select", value: e?.employment_type ?? "full_time", options: [["full_time", "Full-time"], ["part_time", "Part-time"], ["contract", "Contract"], ["intern", "Intern"]] })}
    ${field({ label: "Status", name: "status", type: "select", value: e?.status ?? "onboarding", options: [["onboarding", "Onboarding"], ["active", "Active"], ["on_leave", "On leave"], ["exited", "Exited"]] })}
    ${field({ label: "Joined on", name: "joined_on", type: "date", value: e?.joined_on ?? clock.iso().slice(0, 10), required: true })}${field({ label: "Exit date", name: "exited_on", type: "date", value: e?.exited_on ?? "" })}
    ${canPay ? field({ label: "Monthly CTC (₹)", name: "monthly_ctc", value: e ? e.monthly_ctc / 100 : "", hint: "Visible only to payroll." }) : ""}
    ${field({ label: "Linked KUHU account (email)", name: "account_email", type: "email", value: linked ?? "", hint: "Lets them use My HR. Staff roles are managed in Settings → Staff & roles." })}
    ${field({ label: "Private HR notes", name: "notes", type: "textarea", rows: 3, value: e?.notes, full: true })}
  </div></fieldset>
  <div class="form-actions"><button class="btn primary" type="submit">${e ? "Save" : "Add person"}</button></div></form>`
      : e ? html`<section class="panel person-profile">${portrait(e)}<h2>${e.full_name}</h2><p>${e.title} · ${e.email}</p><p>${statusPill(e.status)}</p></section>` : ""}
${e ? html`<div class="dash-grid">
  <section class="panel"><h2>Leave · ${e.leave_balance} days annual balance</h2>${table(["Dates", "Type", "Days", "Status"], leave.map((l) => [`${fmtDate(l.start_date)} → ${fmtDate(l.end_date)}`, l.type, l.days, statusPill(l.status === "requested" ? "pending" : l.status, l.status)]), { empty: "No leave taken." })}
    ${ctx.user!.caps.has("hr.write") || ctx.user!.caps.has("leave.approve") ? leaveForm(ctx, `/admin/hr/employees/${e.id}/leave`) : ""}</section>
  ${canPay ? html`<section class="panel"><h2>Payslips</h2>${table(["Month", "Gross", "Net", "Status", ""], slips.map((s) => [s.period, money(s.gross), money(s.net), statusPill(s.status), html`<a href="/admin/hr/payslips/${s.id}" target="_blank">View</a>`]), { empty: "No payslips yet." })}</section>` : ""}
</div>` : ""}`);
  });

  r.post("/admin/hr/employees/:id", requireCap("hr.write"), (ctx) => attempt(ctx, `/admin/hr/employees/${ctx.params.id}`, () => {
    const existing = ctx.params.id === "new" ? null : getEmployee(ctx.params.id);
    const fullName = ctx.str("full_name", 120), email = ctx.str("email", 200).toLowerCase();
    if (!fullName || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error("Name and a valid email are required.");
    const accountEmail = ctx.str("account_email", 200);
    const account = accountEmail ? findUserByEmail(accountEmail) : undefined;
    if (accountEmail && !account) throw new Error("No KUHU account uses that email.");
    const id = saveEmployee(existing?.id ?? null, {
      user_id: account?.id ?? null, full_name: fullName, email, phone: ctx.str("phone", 30), title: ctx.str("title", 100),
      department_id: ctx.str("department_id", 60) || null, manager_id: ctx.str("manager_id", 60) || null,
      employment_type: ["full_time", "part_time", "contract", "intern"].includes(ctx.str("employment_type")) ? ctx.str("employment_type") : "full_time",
      status: ["onboarding", "active", "on_leave", "exited"].includes(ctx.str("status")) ? ctx.str("status") : "active",
      joined_on: ctx.str("joined_on", 10) || clock.iso().slice(0, 10), exited_on: ctx.str("exited_on", 10) || null,
      monthly_ctc: ctx.user!.caps.has("payroll.run") ? parseMoney(ctx.str("monthly_ctc")) : existing?.monthly_ctc ?? 0,
      photo_media_id: ctx.str("photo_media_id", 60) || null, notes: ctx.str("notes", 3000),
    }, ctx.user!.id);
    ctx.setFlash(existing ? "Saved." : "Welcome to the team.");
    ctx.redirect(`/admin/hr/employees/${id}`);
  }));

  r.post("/admin/hr/employees/:id/leave", requireCap("hr.write", "leave.approve"), (ctx) => attempt(ctx, `/admin/hr/employees/${ctx.params.id}`, () => {
    requestLeave(ctx.params.id, { type: ctx.str("type"), start: ctx.str("start", 10), end: ctx.str("end", 10), reason: ctx.str("reason", 500) }, ctx.user!.id);
    return "Leave recorded as requested — approve it from Leave.";
  }));

  r.get("/admin/hr/departments", HR, (ctx) => {
    const depts = listDepartments();
    const heads = Object.fromEntries(all<{ id: string; full_name: string }>("SELECT id, full_name FROM employees").map((e) => [e.id, e.full_name]));
    adminView(ctx, "hr", "Departments", html`${hrTabs(ctx, "departments")}
${table(["Department", "Head", "People", ""], depts.map((d) => [d.name, d.head_employee_id ? heads[d.head_employee_id] ?? "—" : "—", d.headcount, html`<a class="text-link" href="/admin/hr/employees?dept=${d.id}">View people</a>`]), { empty: "No departments yet." })}
${ctx.user!.caps.has("hr.write") ? html`<form class="panel form-grid" method="post" action="/admin/hr/departments">${csrf(ctx)}<h2 class="full">Add department</h2>${field({ label: "Name", name: "name", required: true })}${field({ label: "Head", name: "head", type: "select", options: [["", "—"], ...Object.entries(heads) as [string, string][]] })}<div class="form-actions"><button class="btn small primary" type="submit">Add</button></div></form>` : ""}`);
  });

  r.post("/admin/hr/departments", requireCap("hr.write"), (ctx) => attempt(ctx, "/admin/hr/departments", () => {
    const name = ctx.str("name", 80);
    if (!name) throw new Error("Name required.");
    if (one("SELECT 1 FROM departments WHERE name = ?", name)) throw new Error("That department exists.");
    const id = newId("dep");
    insert("departments", { id, name, head_employee_id: ctx.str("head", 60) || null, created_at: clock.iso() });
    audit(ctx.user!.id, "hr.department_created", { type: "department", id });
    return "Department added.";
  }));

  r.get("/admin/hr/leave", HR, (ctx) => {
    const rows = all<LeaveRow & { full_name: string; user_id: string | null }>("SELECT l.*, e.full_name, e.user_id FROM leave_requests l JOIN employees e ON e.id = l.employee_id ORDER BY l.status = 'requested' DESC, l.start_date DESC LIMIT 200");
    const canApprove = ctx.user!.caps.has("leave.approve");
    adminView(ctx, "hr", "Leave", html`${hrTabs(ctx, "leave")}
${table(["Person", "Dates", "Type", "Days", "Reason", "Status", ""], rows.map((l) => [l.full_name, `${fmtDate(l.start_date)} → ${fmtDate(l.end_date)}`, l.type, l.days, l.reason, statusPill(l.status === "requested" ? "pending" : l.status, l.status),
      canApprove && l.status === "requested" ? (l.user_id === ctx.user!.id ? html`<span class="hint">Another approver needed</span>` : html`${postButton(ctx, `/admin/hr/leave/${l.id}/approve`, "Approve", { className: "btn small primary" })} ${postButton(ctx, `/admin/hr/leave/${l.id}/reject`, "Decline", { className: "btn small ghost" })}`) : ""]), { empty: "No leave requests." })}`,
    { sub: "Annual leave draws down each person's balance on approval. Sundays aren't counted." });
  });

  for (const decision of ["approve", "reject"] as const) {
    r.post(`/admin/hr/leave/:id/${decision}`, requireCap("leave.approve"), (ctx) => attempt(ctx, "/admin/hr/leave", () => { decideLeave(ctx.params.id, decision === "approve", ctx.user!.id); return decision === "approve" ? "Approved." : "Declined."; }));
  }

  r.get("/admin/hr/payroll", requireCap("payroll.run"), (ctx) => {
    const runs = all<{ id: string; period: string; status: string; gross: number; deductions: number; net: number; created_by: string | null; employees: number }>("SELECT r.*, (SELECT COUNT(*) FROM payslips s WHERE s.run_id = r.id) AS employees FROM payroll_runs r ORDER BY period DESC");
    const nextPeriod = new Date(clock.ms()).toISOString().slice(0, 7);
    adminView(ctx, "hr", "Payroll", html`${hrTabs(ctx, "payroll")}
${table(["Month", "People", "Gross", "Deductions", "Net pay", "Status", ""], runs.map((x) => [x.period, x.employees, money(x.gross), money(x.deductions), money(x.net), statusPill(x.status === "draft" ? "draft" : x.status === "approved" ? "approved" : "completed", x.status), html`<a class="btn small" href="/admin/hr/payroll/${x.id}">Open</a>`]), { empty: "No payroll runs yet." })}
<form class="panel form-grid" method="post" action="/admin/hr/payroll">${csrf(ctx)}<h2 class="full">Prepare payroll</h2>${field({ label: "Month", name: "period", type: "month", value: nextPeriod, required: true })}<div class="form-actions"><button class="btn small primary" type="submit">Prepare run</button></div>
<p class="hint full">Calculates gross, PF (12% of basic), professional tax, an indicative TDS and unpaid-leave deductions for everyone active. A second person approves before payment. Confirm statutory figures with your payroll advisor.</p></form>`);
  });

  r.post("/admin/hr/payroll", requireCap("payroll.run"), (ctx) => attempt(ctx, "/admin/hr/payroll", () => {
    const id = preparePayroll(ctx.str("period", 7), ctx.user!.id);
    ctx.setFlash("Payroll prepared. Review it, then ask a colleague to approve.");
    ctx.redirect(`/admin/hr/payroll/${id}`);
  }));

  r.get("/admin/hr/payroll/:id", requireCap("payroll.run"), (ctx) => {
    const run_ = one<{ id: string; period: string; status: string; gross: number; net: number; deductions: number; created_by: string | null }>("SELECT * FROM payroll_runs WHERE id = ?", ctx.params.id);
    if (!run_) throw new HttpError(404, "Payroll run not found.");
    const slips = all<{ id: string; full_name: string; code: string; gross: number; pf: number; professional_tax: number; tds: number; unpaid_leave_deduction: number; net: number }>("SELECT s.*, e.full_name, e.code FROM payslips s JOIN employees e ON e.id = s.employee_id WHERE s.run_id = ? ORDER BY e.full_name", run_.id);
    adminView(ctx, "hr", `Payroll ${run_.period}`, html`${hrTabs(ctx, "payroll")}
<div class="stat-grid four">${stat(slips.length, "people")}${stat(money(run_.gross), "gross")}${stat(money(run_.deductions), "deductions")}${stat(money(run_.net), "net pay")}</div>
${table(["Person", "Gross", "PF", "PT", "TDS", "Unpaid leave", "Net", ""], slips.map((s) => [html`${s.full_name}<span class="hint">${s.code}</span>`, money(s.gross), money(s.pf), money(s.professional_tax), money(s.tds), money(s.unpaid_leave_deduction), html`<strong>${money(s.net)}</strong>`, html`<a href="/admin/hr/payslips/${s.id}" target="_blank">Payslip</a>`]))}
<div class="form-actions">${run_.status !== "draft" ? html`<a class="btn small ghost" href="/admin/hr/payroll/${run_.id}/bank.csv">Bank transfer file</a>` : ""}
  ${run_.status === "draft" ? (run_.created_by === ctx.user!.id ? html`<span class="hint">Waiting for a second person to approve.</span>${postButton(ctx, `/admin/hr/payroll/${run_.id}/discard`, "Discard draft", { className: "btn small ghost", confirm: "Discard this draft run?" })}` : postButton(ctx, `/admin/hr/payroll/${run_.id}/advance`, "Approve payroll", { className: "btn small primary" }))
      : run_.status === "approved" ? postButton(ctx, `/admin/hr/payroll/${run_.id}/advance`, "Mark as paid & post to books", { className: "btn small primary", confirm: "Confirm salaries have been transferred?" }) : pill("Paid", "ok")}</div>`);
  });

  r.post("/admin/hr/payroll/:id/advance", requireCap("payroll.run"), (ctx) => attempt(ctx, `/admin/hr/payroll/${ctx.params.id}`, () => advancePayroll(ctx.params.id, ctx.user!.id) === "paid" ? "Payroll paid and posted to the books." : "Payroll approved."));
  r.post("/admin/hr/payroll/:id/discard", requireCap("payroll.run"), (ctx) => attempt(ctx, "/admin/hr/payroll", () => {
    run("DELETE FROM payroll_runs WHERE id = ? AND status = 'draft'", ctx.params.id);
    audit(ctx.user!.id, "payroll.discarded", { type: "payroll", id: ctx.params.id });
    return "Draft discarded.";
  }));
  r.get("/admin/hr/payroll/:id/bank.csv", requireCap("payroll.run"), (ctx) => {
    audit(ctx.user!.id, "payroll.bank_file", { type: "payroll", id: ctx.params.id }, { ip: ctx.ip });
    ctx.send(200, toCsv([["employee_code", "name", "email", "net_amount"], ...all<Record<string, string | number>>("SELECT e.code, e.full_name, e.email, s.net FROM payslips s JOIN employees e ON e.id = s.employee_id WHERE s.run_id = ?", ctx.params.id).map((x) => [x.code, x.full_name, x.email, Number(x.net) / 100])]), "text/csv; charset=utf-8", { "Content-Disposition": 'attachment; filename="payroll-bank-transfers.csv"' });
  });

  r.get("/admin/hr/payslips/:id", requireStaff, (ctx) => {
    const s = one<{ employee_id: string; run_id: string; gross: number; pf: number; professional_tax: number; tds: number; unpaid_leave_deduction: number; net: number }>("SELECT * FROM payslips WHERE id = ?", ctx.params.id);
    if (!s) throw new HttpError(404, "Payslip not found.");
    const e = getEmployee(s.employee_id)!;
    if (!ctx.user!.caps.has("payroll.run") && e.user_id !== ctx.user!.id) throw new HttpError(403, "You can only view your own payslips.");
    const r_ = one<{ period: string; status: string }>("SELECT period, status FROM payroll_runs WHERE id = ?", s.run_id)!;
    adminView(ctx, "hr", `Payslip · ${r_.period}`, html`<div class="invoice payslip"><header class="invoice-head"><div><img src="/static/images/logo.png" alt="KUHU" width="84" height="84"></div><div class="invoice-meta"><h2>Payslip</h2><p>${r_.period}<br>${statusPill(r_.status)}</p></div></header>
  <p><strong>${e.full_name}</strong> · ${e.code}<br>${e.title}</p>
  ${table(["", "Amount"], [["Gross salary", money(s.gross)], ["Provident fund (employee)", `− ${money(s.pf)}`], ["Professional tax", `− ${money(s.professional_tax)}`], ["Income tax (TDS)", `− ${money(s.tds)}`], ["Unpaid leave", `− ${money(s.unpaid_leave_deduction)}`], [html`<strong>Net pay</strong>`, html`<strong>${money(s.net)}</strong>`]])}
  <button class="btn small no-print" type="button" data-print>Print</button></div>`);
  });

  // ---- self-service ----
  r.get("/admin/hr/me", requireStaff, (ctx) => {
    const e = employeeForUser(ctx.user!.id);
    if (!e) return adminView(ctx, "hr", "My HR", html`<div class="empty-state">Your account isn't linked to an employee record yet. Ask HR to link ${ctx.user!.email}.</div>`);
    const leave = all<LeaveRow>("SELECT * FROM leave_requests WHERE employee_id = ? ORDER BY start_date DESC", e.id);
    const slips = all<{ id: string; period: string; net: number }>("SELECT s.id, r.period, s.net FROM payslips s JOIN payroll_runs r ON r.id = s.run_id WHERE s.employee_id = ? AND r.status = 'paid' ORDER BY r.period DESC", e.id);
    adminView(ctx, "hr", "My HR", html`
<div class="split"><section class="panel person-profile">${portrait(e)}<h2>${e.full_name}</h2><p>${e.title} · ${e.code}</p><ul class="detail-list"><li><span>Joined</span>${fmtDate(e.joined_on)}</li><li><span>Annual leave left</span>${e.leave_balance} days</li></ul></section>
<section class="panel"><h2>Request time off</h2>${leaveForm(ctx, "/admin/hr/me/leave")}</section></div>
<div class="dash-grid"><section class="panel"><h2>My leave</h2>${table(["Dates", "Type", "Days", "Status"], leave.map((l) => [`${fmtDate(l.start_date)} → ${fmtDate(l.end_date)}`, l.type, l.days, statusPill(l.status === "requested" ? "pending" : l.status, l.status)]), { empty: "None yet." })}</section>
<section class="panel"><h2>My payslips</h2>${table(["Month", "Net", ""], slips.map((s) => [s.period, money(s.net), html`<a href="/admin/hr/payslips/${s.id}" target="_blank">View</a>`]), { empty: "None yet." })}</section></div>`);
  });

  r.post("/admin/hr/me/leave", requireStaff, (ctx) => attempt(ctx, "/admin/hr/me", () => {
    const e = employeeForUser(ctx.user!.id);
    if (!e) throw new Error("No employee record.");
    requestLeave(e.id, { type: ctx.str("type"), start: ctx.str("start", 10), end: ctx.str("end", 10), reason: ctx.str("reason", 500) }, ctx.user!.id);
    return "Request sent to your approver.";
  }));
}

function leaveForm(ctx: Context, action: string) {
  return html`<form method="post" action="${action}" class="form-grid">${csrf(ctx)}
  ${field({ label: "Type", name: "type", type: "select", options: [["annual", "Annual"], ["sick", "Sick"], ["unpaid", "Unpaid"], ["parental", "Parental"], ["other", "Other"]] })}
  ${field({ label: "From", name: "start", type: "date", required: true })}${field({ label: "To", name: "end", type: "date", required: true })}
  ${field({ label: "Note", name: "reason" })}<div class="form-actions full"><button class="btn small primary" type="submit">Request</button></div></form>`;
}
