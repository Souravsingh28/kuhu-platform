import { all, insert, nextCounter, one, run, tx, update } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { erpUrl } from "../config.ts";
import { newId } from "../lib/security.ts";
import { postJournal } from "./accounting.ts";
import { audit } from "./audit.ts";
import { notify } from "./notify.ts";

export interface EmployeeRow {
  id: string; code: string; user_id: string | null; full_name: string; email: string; phone: string; title: string; department_id: string | null;
  manager_id: string | null; employment_type: string; status: string; joined_on: string; exited_on: string | null; monthly_ctc: number;
  leave_balance: number; photo_media_id: string | null; notes: string; created_at: string; updated_at: string;
}
export interface LeaveRow { id: string; employee_id: string; type: string; start_date: string; end_date: string; days: number; reason: string; status: string; decided_by: string | null; created_at: string }

export const getEmployee = (id: string) => one<EmployeeRow>("SELECT * FROM employees WHERE id = ?", id);
export const employeeForUser = (userId: string) => one<EmployeeRow>("SELECT * FROM employees WHERE user_id = ? AND status != 'exited'", userId);
export const listDepartments = () => all<{ id: string; name: string; head_employee_id: string | null; headcount: number }>(
  "SELECT d.*, (SELECT COUNT(*) FROM employees e WHERE e.department_id = d.id AND e.status != 'exited') AS headcount FROM departments d ORDER BY d.name",
);

export function saveEmployee(id: string | null, input: Omit<EmployeeRow, "id" | "code" | "created_at" | "updated_at" | "leave_balance" | "exited_on"> & { exited_on?: string | null }, actorId: string) {
  const now = clock.iso();
  return tx(() => {
    if (id) {
      const before = getEmployee(id);
      update("employees", id, { ...input, exited_on: input.status === "exited" ? input.exited_on ?? now.slice(0, 10) : null, updated_at: now });
      audit(actorId, "hr.employee_updated", { type: "employee", id }, { before: { ...before, monthly_ctc: undefined }, after: { status: input.status, title: input.title } });
      return id;
    }
    const newIdValue = newId("emp");
    insert("employees", { id: newIdValue, code: `EMP-${String(nextCounter("employee")).padStart(4, "0")}`, ...input, leave_balance: 18, created_at: now, updated_at: now });
    audit(actorId, "hr.employee_created", { type: "employee", id: newIdValue });
    return newIdValue;
  });
}

function daysBetween(start: string, end: string) {
  let n = 0;
  for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() !== 0) n++; // Sundays off
  return n;
}

export function requestLeave(employeeId: string, input: { type: string; start: string; end: string; reason: string }, actorId: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.start) || !/^\d{4}-\d{2}-\d{2}$/.test(input.end) || input.end < input.start) throw new Error("Choose a valid date range.");
  const days = daysBetween(input.start, input.end);
  if (!days) throw new Error("That range has no working days.");
  const overlap = one("SELECT 1 FROM leave_requests WHERE employee_id = ? AND status IN ('requested','approved') AND start_date <= ? AND end_date >= ?", employeeId, input.end, input.start);
  if (overlap) throw new Error("This overlaps an existing leave request.");
  const id = newId("lv");
  insert("leave_requests", { id, employee_id: employeeId, type: ["annual", "sick", "unpaid", "parental", "other"].includes(input.type) ? input.type : "other", start_date: input.start, end_date: input.end, days, reason: input.reason, status: "requested", created_at: clock.iso(), updated_at: clock.iso() });
  audit(actorId, "hr.leave_requested", { type: "leave", id });
  return id;
}

export function decideLeave(id: string, approve: boolean, actorId: string) {
  const l = one<LeaveRow>("SELECT * FROM leave_requests WHERE id = ?", id);
  if (!l || l.status !== "requested") throw new Error("This request has already been decided.");
  const emp = getEmployee(l.employee_id)!;
  if (emp.user_id === actorId) throw new Error("You can't approve your own leave.");
  tx(() => {
    run("UPDATE leave_requests SET status = ?, decided_by = ?, updated_at = ? WHERE id = ?", approve ? "approved" : "rejected", actorId, clock.iso(), id);
    if (approve && l.type === "annual") run("UPDATE employees SET leave_balance = leave_balance - ? WHERE id = ?", l.days, l.employee_id);
    audit(actorId, `hr.leave_${approve ? "approved" : "rejected"}`, { type: "leave", id });
  });
  if (emp.user_id) notify(emp.user_id, { type: "hr", title: `Leave ${approve ? "approved" : "not approved"}`, body: `${l.start_date} → ${l.end_date} (${l.days} day${l.days === 1 ? "" : "s"})`, link: erpUrl("/admin/hr/me") });
}

/** Indicative Indian payroll: PF 12% of basic (50% of CTC, capped), ₹200 PT, flat TDS estimate. Review with a payroll professional. */
export function computePayslip(e: EmployeeRow, period: string) {
  const gross = e.monthly_ctc;
  const basic = Math.round(gross * 0.5);
  const pf = Math.min(Math.round(basic * 0.12), 180_000);
  const pt = gross > 1_500_000 ? 20_000 : 0;
  const annualTaxable = (gross - pf) * 12;
  const tds = annualTaxable > 120_000_000 ? Math.round((gross - pf) * 0.1) : 0;
  const [y, m] = period.split("-").map(Number);
  const first = `${period}-01`, last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  const unpaid = all<{ start_date: string; end_date: string }>("SELECT start_date, end_date FROM leave_requests WHERE employee_id = ? AND type = 'unpaid' AND status = 'approved' AND start_date <= ? AND end_date >= ?", e.id, last, first)
    .reduce((s, l) => s + daysBetween(l.start_date < first ? first : l.start_date, l.end_date > last ? last : l.end_date), 0);
  const unpaidDeduction = Math.round((gross / 30) * unpaid);
  return { gross, pf, professional_tax: pt, tds, unpaid_leave_deduction: unpaidDeduction, net: Math.max(0, gross - pf - pt - tds - unpaidDeduction) };
}

export function preparePayroll(period: string, actorId: string) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new Error("Choose a month.");
  if (one("SELECT 1 FROM payroll_runs WHERE period = ?", period)) throw new Error("A payroll run already exists for that month.");
  const emps = all<EmployeeRow>("SELECT * FROM employees WHERE status IN ('active','on_leave') AND monthly_ctc > 0 AND joined_on <= ?", `${period}-31`);
  if (!emps.length) throw new Error("No active employees with salary set.");
  return tx(() => {
    const id = newId("pay");
    let gross = 0, net = 0;
    insert("payroll_runs", { id, period, status: "draft", created_by: actorId, created_at: clock.iso(), updated_at: clock.iso() });
    for (const e of emps) {
      const s = computePayslip(e, period);
      gross += s.gross; net += s.net;
      insert("payslips", { id: newId("psl"), run_id: id, employee_id: e.id, ...s });
    }
    run("UPDATE payroll_runs SET gross = ?, net = ?, deductions = ? WHERE id = ?", gross, net, gross - net, id);
    audit(actorId, "payroll.prepared", { type: "payroll", id }, { meta: { period, employees: emps.length } });
    return id;
  });
}

export function advancePayroll(id: string, actorId: string) {
  const r = one<{ id: string; period: string; status: string; created_by: string | null; gross: number }>("SELECT * FROM payroll_runs WHERE id = ?", id);
  if (!r) throw new Error("Payroll run not found.");
  if (r.status === "draft") {
    if (r.created_by === actorId) throw new Error("Payroll must be approved by someone other than the preparer.");
    run("UPDATE payroll_runs SET status = 'approved', approved_by = ?, updated_at = ? WHERE id = ?", actorId, clock.iso(), id);
    audit(actorId, "payroll.approved", { type: "payroll", id });
    return "approved";
  }
  if (r.status === "approved") {
    const t = one<{ pf: number; pt: number; tds: number; unpaid: number; net: number }>("SELECT SUM(pf) AS pf, SUM(professional_tax) AS pt, SUM(tds) AS tds, SUM(unpaid_leave_deduction) AS unpaid, SUM(net) AS net FROM payslips WHERE run_id = ?", id)!;
    tx(() => {
      run("UPDATE payroll_runs SET status = 'paid', updated_at = ? WHERE id = ?", clock.iso(), id);
      postJournal({ date: clock.iso(), memo: `Payroll ${r.period}`, source: "payroll", sourceRef: id, actorId,
        lines: [{ account: "6000", debit: r.gross - t.unpaid }, { account: "2300", credit: t.pf }, { account: "2400", credit: t.pt }, { account: "2200", credit: t.tds }, { account: "1000", credit: t.net }] });
      audit(actorId, "payroll.paid", { type: "payroll", id });
    });
    for (const p of all<{ user_id: string | null }>("SELECT e.user_id FROM payslips s JOIN employees e ON e.id = s.employee_id WHERE s.run_id = ?", id)) {
      if (p.user_id) notify(p.user_id, { type: "hr", title: `Payslip for ${r.period} is ready`, link: erpUrl("/admin/hr/me") });
    }
    return "paid";
  }
  throw new Error("This run is already paid.");
}
