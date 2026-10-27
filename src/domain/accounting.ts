import { all, insert, nextCounter, one, run, tx } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";

/**
 * Double-entry books. Gateway activity is posted automatically from the payment ledger;
 * expenses, payroll and settlements post when approved/paid. Amounts are paise.
 * Not a replacement for a qualified accountant's review of GST/TDS treatment.
 */
export const DEFAULT_ACCOUNTS: [string, string, "asset" | "liability" | "equity" | "income" | "expense"][] = [
  ["1000", "Bank — current account", "asset"],
  ["1100", "Payment gateway clearing", "asset"],
  ["1200", "Inventory", "asset"],
  ["1300", "GST input credit", "asset"],
  ["2000", "GST output payable", "liability"],
  ["2100", "Salaries payable", "liability"],
  ["2200", "TDS payable", "liability"],
  ["2300", "PF payable", "liability"],
  ["2400", "Professional tax payable", "liability"],
  ["2500", "Accounts payable", "liability"],
  ["3000", "Owner's equity", "equity"],
  ["4000", "Membership revenue", "income"],
  ["4100", "Shop sales", "income"],
  ["4200", "Event & experience income", "income"],
  ["4900", "Refunds & chargebacks", "income"],
  ["6000", "Salaries & wages", "expense"],
  ["6100", "Venues & event costs", "expense"],
  ["6200", "Marketing", "expense"],
  ["6300", "Software & hosting", "expense"],
  ["6400", "Payment gateway fees", "expense"],
  ["6500", "Office & administration", "expense"],
  ["6600", "Professional fees", "expense"],
  ["6700", "Travel", "expense"],
  ["6800", "Cost of goods sold", "expense"],
];

export interface Line { account: string; debit?: number; credit?: number }

export function ensureAccounts() {
  for (const [code, name, type] of DEFAULT_ACCOUNTS) run("INSERT OR IGNORE INTO accounts (code, name, type, system) VALUES (?, ?, ?, 1)", code, name, type);
}

export const listAccounts = () => all<{ code: string; name: string; type: string; system: number; active: number }>("SELECT * FROM accounts ORDER BY code");

/** Posts a balanced entry. Idempotent per (source, sourceRef). Returns the entry id, or null if already posted. */
export function postJournal(input: { date: string; memo: string; source: string; sourceRef?: string | null; lines: Line[]; actorId?: string | null }): string | null {
  const lines = input.lines.filter((l) => (l.debit ?? 0) !== 0 || (l.credit ?? 0) !== 0);
  const dr = lines.reduce((s, l) => s + (l.debit ?? 0), 0);
  const cr = lines.reduce((s, l) => s + (l.credit ?? 0), 0);
  if (!lines.length) return null;
  if (dr !== cr) throw new Error(`Entry does not balance (debits ${dr} ≠ credits ${cr}).`);
  for (const l of lines) if (!one("SELECT 1 FROM accounts WHERE code = ?", l.account)) throw new Error(`Unknown account ${l.account}.`);
  if (input.sourceRef && one("SELECT 1 FROM journal_entries WHERE source = ? AND source_ref = ?", input.source, input.sourceRef)) return null;
  return tx(() => {
    const id = newId("jnl");
    insert("journal_entries", { id, number: `JV-${String(nextCounter("journal")).padStart(6, "0")}`, entry_date: input.date.slice(0, 10), memo: input.memo, source: input.source, source_ref: input.sourceRef ?? null, created_by: input.actorId ?? null, created_at: clock.iso() });
    for (const l of lines) insert("journal_lines", { id: newId("jln"), entry_id: id, account_code: l.account, debit: l.debit ?? 0, credit: l.credit ?? 0 });
    return id;
  });
}

const incomeAccount = (kind: string) => (kind === "order" ? "4100" : "4000");

/** Posts any payment-ledger rows not yet in the books (charges, refunds, disputes). */
export function syncLedgerToBooks() {
  const rows = all<{ id: string; entry_type: string; amount: number; payment_id: string | null; created_at: string; kind: string | null; total: number | null; tax: number | null }>(
    `SELECT l.id, l.entry_type, l.amount, l.payment_id, l.created_at, p.kind, i.total, i.tax FROM ledger_entries l
       LEFT JOIN payments p ON p.id = l.payment_id LEFT JOIN invoices i ON i.payment_id = l.payment_id
      WHERE NOT EXISTS (SELECT 1 FROM journal_entries j WHERE j.source = 'gateway' AND j.source_ref = l.id) ORDER BY l.created_at`,
  );
  let posted = 0;
  for (const r of rows) {
    const amt = Math.abs(r.amount);
    const taxShare = r.total ? Math.round(((r.tax ?? 0) * amt) / r.total) : Math.round((amt * 18) / 118);
    const income = incomeAccount(r.kind ?? "membership");
    let lines: Line[] = [];
    if (r.entry_type === "charge") lines = [{ account: "1100", debit: amt }, { account: income, credit: amt - taxShare }, { account: "2000", credit: taxShare }];
    else if (r.entry_type === "refund" || r.entry_type === "dispute") lines = [{ account: "4900", debit: amt - taxShare }, { account: "2000", debit: taxShare }, { account: "1100", credit: amt }];
    else if (r.entry_type === "dispute_won") lines = [{ account: "1100", debit: amt }, { account: "4900", credit: amt - taxShare }, { account: "2000", credit: taxShare }];
    if (lines.length && postJournal({ date: r.created_at, memo: `Gateway ${r.entry_type.replace("_", " ")} (${r.kind ?? "payment"})`, source: "gateway", sourceRef: r.id, lines })) posted++;
  }
  return posted;
}

export interface Balance { code: string; name: string; type: string; debit: number; credit: number; balance: number }

/** Natural balance: debit-positive for assets/expenses, credit-positive otherwise. */
export function balances(from = "0000-01-01", to = "9999-12-31"): Balance[] {
  return all<{ code: string; name: string; type: string; debit: number; credit: number }>(
    `SELECT a.code, a.name, a.type, COALESCE(SUM(l.debit), 0) AS debit, COALESCE(SUM(l.credit), 0) AS credit FROM accounts a
       LEFT JOIN journal_lines l ON l.account_code = a.code AND l.entry_id IN (SELECT id FROM journal_entries WHERE entry_date BETWEEN ? AND ?)
      GROUP BY a.code ORDER BY a.code`, from, to,
  ).map((a) => ({ ...a, balance: ["asset", "expense"].includes(a.type) ? a.debit - a.credit : a.credit - a.debit }));
}

export function profitAndLoss(from: string, to: string) {
  const b = balances(from, to);
  const income = b.filter((x) => x.type === "income" && (x.debit || x.credit));
  const expense = b.filter((x) => x.type === "expense" && (x.debit || x.credit));
  const totalIncome = income.reduce((s, x) => s + x.balance, 0);
  const totalExpense = expense.reduce((s, x) => s + x.balance, 0);
  return { income, expense, totalIncome, totalExpense, net: totalIncome - totalExpense };
}

export function gstSummary(from: string, to: string) {
  const b = balances(from, to);
  const output = b.find((x) => x.code === "2000")!;
  const input = b.find((x) => x.code === "1300")!;
  return { output: output.credit - output.debit, input: input.debit - input.credit, payable: output.credit - output.debit - (input.debit - input.credit) };
}

/** Moves settled funds from gateway clearing to the bank, booking gateway fees. */
export function recordSettlement(amountReceived: number, fees: number, date: string, actorId: string, reference: string) {
  const fee = Math.max(0, fees);
  const id = postJournal({ date, memo: `Gateway settlement ${reference}`, source: "settlement", sourceRef: reference || null, actorId,
    lines: [{ account: "1000", debit: amountReceived }, { account: "6400", debit: fee }, { account: "1100", credit: amountReceived + fee }] });
  audit(actorId, "accounting.settlement", { type: "journal", id }, { meta: { amountReceived, fees, reference } });
  return id;
}

// ---------------- expenses ----------------
export interface ExpenseRow { id: string; number: string; account_code: string; vendor_id: string | null; description: string; amount: number; gst: number; incurred_on: string; status: string; receipt_media_id: string | null; submitted_by: string | null; approved_by: string | null; created_at: string }

export function submitExpense(input: { accountCode: string; vendorId: string | null; description: string; amount: number; gst: number; incurredOn: string; receiptMediaId: string | null; actorId: string }) {
  if (!one("SELECT 1 FROM accounts WHERE code = ? AND type = 'expense'", input.accountCode)) throw new Error("Choose an expense category.");
  if (input.amount <= 0) throw new Error("Enter the amount.");
  const id = newId("exp");
  insert("expenses", { id, number: `EXP-${String(nextCounter("expense")).padStart(5, "0")}`, account_code: input.accountCode, vendor_id: input.vendorId, description: input.description, amount: input.amount, gst: Math.max(0, input.gst), incurred_on: input.incurredOn, status: "submitted", receipt_media_id: input.receiptMediaId, submitted_by: input.actorId, created_at: clock.iso(), updated_at: clock.iso() });
  audit(input.actorId, "expense.submitted", { type: "expense", id });
  return id;
}

export function decideExpense(id: string, action: "approve" | "reject" | "pay", actorId: string) {
  const e = one<ExpenseRow>("SELECT * FROM expenses WHERE id = ?", id);
  if (!e) throw new Error("Expense not found.");
  if (e.submitted_by === actorId && action === "approve") throw new Error("Expenses must be approved by someone other than the submitter.");
  const next = { approve: "approved", reject: "rejected", pay: "paid" }[action];
  const allowed = { approve: ["submitted"], reject: ["submitted", "approved"], pay: ["approved"] }[action];
  if (!allowed.includes(e.status)) throw new Error(`Cannot ${action} an expense that is ${e.status}.`);
  tx(() => {
    run("UPDATE expenses SET status = ?, approved_by = COALESCE(approved_by, ?), updated_at = ? WHERE id = ?", next, actorId, clock.iso(), id);
    if (action === "pay") postJournal({ date: clock.iso(), memo: `${e.number}: ${e.description}`, source: "expense", sourceRef: e.id, actorId,
      lines: [{ account: e.account_code, debit: e.amount - e.gst }, { account: "1300", debit: e.gst }, { account: "1000", credit: e.amount }] });
    audit(actorId, `expense.${next}`, { type: "expense", id });
  });
}
