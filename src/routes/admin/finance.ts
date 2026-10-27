import { all, insert, one, parseJson } from "../../db/index.ts";
import { addDays, clock } from "../../lib/clock.ts";
import { fmtDate, fmtDateTime, money, parseMoney, toCsv } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html, type SafeHtml } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import {
  balances, decideExpense, gstSummary, listAccounts, postJournal, profitAndLoss, recordSettlement, submitExpense, syncLedgerToBooks, type ExpenseRow, type Line,
} from "../../domain/accounting.ts";
import { audit } from "../../domain/audit.ts";
import { mediaUrlById } from "../../domain/media.ts";
import { approveRefund, getPayment, rejectRefund, requestRefund } from "../../domain/payments.ts";
import { mediaField } from "../../views/media.ts";
import { getInvoice, invoiceDocument } from "../../views/documents.ts";
import { erpBareDocument } from "../../views/erp.ts";
import { csrf, field, pill, postButton, stat, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt, backTo, page, PAGE_SIZE } from "./kit.ts";

const finTabs = (ctx: Context, active: string) => {
  const c = ctx.user!.caps;
  const pendingRefunds = one<{ n: number }>("SELECT COUNT(*) AS n FROM refunds WHERE status = 'requested'")?.n ?? 0;
  const pendingExp = one<{ n: number }>("SELECT COUNT(*) AS n FROM expenses WHERE status IN ('submitted','approved')")?.n ?? 0;
  return tabs([
    ...(c.has("finance.read") ? [{ href: "/admin/finance", label: "Overview", active: active === "overview" }, { href: "/admin/finance/payments", label: "Payments", active: active === "payments" }, { href: "/admin/finance/invoices", label: "Invoices", active: active === "invoices" }] : []),
    { href: "/admin/finance/refunds", label: "Refunds", active: active === "refunds", count: pendingRefunds },
    ...(c.has("accounting.read") ? [{ href: "/admin/finance/reports", label: "Reports", active: active === "reports" }, { href: "/admin/finance/journal", label: "Journal", active: active === "journal" }, { href: "/admin/finance/accounts", label: "Chart of accounts", active: active === "accounts" }] : []),
    { href: "/admin/finance/expenses", label: "Expenses", active: active === "expenses", count: c.has("expenses.approve") ? pendingExp : 0 },
    ...(c.has("finance.read") ? [{ href: "/admin/finance/webhooks", label: "Gateway log", active: active === "webhooks" }] : []),
  ]);
};

function period(ctx: Context) {
  const preset = ctx.query.get("period") ?? "this_month";
  const now = new Date(clock.ms() + 5.5 * 3_600_000);
  const y = now.getUTCFullYear(), m = now.getUTCMonth();
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const fyStart = m >= 3 ? y : y - 1;
  const ranges: Record<string, [string, string, string]> = {
    this_month: [iso(new Date(Date.UTC(y, m, 1))), iso(new Date(Date.UTC(y, m + 1, 0))), "This month"],
    last_month: [iso(new Date(Date.UTC(y, m - 1, 1))), iso(new Date(Date.UTC(y, m, 0))), "Last month"],
    this_quarter: [iso(new Date(Date.UTC(y, Math.floor(m / 3) * 3, 1))), iso(new Date(Date.UTC(y, Math.floor(m / 3) * 3 + 3, 0))), "This quarter"],
    this_fy: [`${fyStart}-04-01`, `${fyStart + 1}-03-31`, `FY ${fyStart}-${String((fyStart + 1) % 100).padStart(2, "0")}`],
    all: ["0000-01-01", "9999-12-31", "All time"],
  };
  const from = ctx.query.get("from"), to = ctx.query.get("to");
  if (from && to && /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to)) return { from, to, label: `${fmtDate(from)} – ${fmtDate(to)}`, preset: "custom" };
  const [f, t, label] = ranges[preset] ?? ranges.this_month;
  return { from: f, to: t, label, preset };
}

const periodPicker = (p: ReturnType<typeof period>, base: string) => html`<form class="toolbar period-picker" method="get" action="${base}">
  <div class="filter-row">${[["this_month", "This month"], ["last_month", "Last month"], ["this_quarter", "Quarter"], ["this_fy", "Financial year"], ["all", "All time"]].map(([k, l]) => html`<a class="filter-chip ${p.preset === k ? "active" : ""}" href="${base}?period=${k}">${l}</a>`)}</div>
  <div class="inline-grid">${field({ label: "From", name: "from", type: "date", value: p.preset === "custom" ? p.from : "" })}${field({ label: "To", name: "to", type: "date", value: p.preset === "custom" ? p.to : "" })}<button class="btn small" type="submit">Apply</button></div></form>`;

const moneyCell = (n: number) => html`<span class="num ${n < 0 ? "neg" : ""}">${n < 0 ? `(${money(-n)})` : money(n)}</span>`;

export function registerAdminFinance(r: Router) {
  r.get("/admin/finance", requireCap("finance.read", "refunds.approve", "refunds.request", "accounting.read", "expenses.submit"), (ctx) => {
    if (!ctx.user!.caps.has("finance.read")) return ctx.redirect(ctx.user!.caps.has("refunds.request") || ctx.user!.caps.has("refunds.approve") ? "/admin/finance/refunds" : "/admin/finance/expenses");
    syncLedgerToBooks();
    const p = period(ctx);
    const pl = profitAndLoss(p.from, p.to);
    const gst = gstSummary(p.from, p.to);
    const bal = Object.fromEntries(balances().map((b) => [b.code, b.balance]));
    const byKind = all<{ kind: string; gross: number; refunds: number; n: number }>(
      `SELECT p.kind, SUM(CASE WHEN l.entry_type = 'charge' THEN l.amount ELSE 0 END) AS gross, SUM(CASE WHEN l.entry_type != 'charge' THEN l.amount ELSE 0 END) AS refunds, COUNT(DISTINCT p.id) AS n
         FROM ledger_entries l JOIN payments p ON p.id = l.payment_id WHERE substr(l.created_at, 1, 10) BETWEEN ? AND ? GROUP BY p.kind`, p.from, p.to);
    const methods = all<{ method: string; n: number; s: number }>("SELECT COALESCE(method, 'other') AS method, COUNT(*) AS n, SUM(amount) AS s FROM payments WHERE status != 'failed' AND substr(created_at, 1, 10) BETWEEN ? AND ? GROUP BY method ORDER BY s DESC", p.from, p.to);
    const months = Array.from({ length: 6 }, (_, i) => { const d = new Date(clock.ms()); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - (5 - i)); return d.toISOString().slice(0, 7); });
    const monthly = months.map((mth) => ({ mth, pl: profitAndLoss(`${mth}-01`, `${mth}-31`) }));
    const maxM = Math.max(1, ...monthly.map((x) => Math.max(x.pl.totalIncome, x.pl.totalExpense)));
    adminView(ctx, "finance", "Finance & Accounting", html`${finTabs(ctx, "overview")}${periodPicker(p, "/admin/finance")}
<div class="stat-grid four">
  ${stat(money(pl.totalIncome), `net revenue · ${p.label}`)}${stat(money(pl.totalExpense), "expenses")}${stat(money(pl.net), "net profit / (loss)")}${stat(money(gst.payable), "GST payable (output − input)")}
  ${stat(money(bal["1000"] ?? 0), "bank balance")}${stat(money(bal["1100"] ?? 0), "awaiting gateway settlement")}${stat(money(["2100", "2200", "2300", "2400"].reduce((s, c) => s + (bal[c] ?? 0), 0)), "payroll & statutory liabilities")}${stat(money(bal["2500"] ?? 0), "accounts payable")}
</div>
<div class="dash-grid">
  <section class="panel"><div class="panel-head"><h2>Income vs expenses · 6 months</h2><a class="text-link" href="/admin/finance/reports">Reports →</a></div>
    <div class="dual-chart" role="img" aria-label="Monthly income and expenses">${monthly.map((x) => html`<div class="dual-col"><div class="dual-bars"><i class="in" style="--h:${Math.round((x.pl.totalIncome / maxM) * 100)}%" title="Income ${money(x.pl.totalIncome)}"></i><i class="out" style="--h:${Math.round((x.pl.totalExpense / maxM) * 100)}%" title="Expenses ${money(x.pl.totalExpense)}"></i></div><span>${new Date(`${x.mth}-01`).toLocaleDateString("en-IN", { month: "short" })}</span></div>`)}</div>
    <div class="legend"><span class="in">Income</span><span class="out">Expenses</span></div></section>
  <section class="panel"><h2>Revenue streams</h2>${table(["Stream", "Payments", "Gross", "Refunds & disputes", "Net"], byKind.map((k) => [k.kind, k.n, money(k.gross), moneyCell(k.refunds), money(k.gross + k.refunds)]), { empty: "No payments in this period." })}</section>
  <section class="panel"><h2>Payment methods</h2>${methods.length ? html`<div class="hbars">${methods.map((m) => html`<div class="hbar"><span>${m.method}</span><div><i style="--w:${Math.round((m.s / Math.max(1, methods[0].s)) * 100)}%"></i></div><strong>${money(m.s)}</strong></div>`)}</div>` : html`<p class="hint">No payments.</p>`}</section>
  ${ctx.user!.caps.has("accounting.write") ? html`<section class="panel"><h2>Record a gateway settlement</h2><p class="hint">Move settled funds from gateway clearing to the bank and book the gateway's fees.</p>
    <form method="post" action="/admin/finance/settlement" class="form-grid">${csrf(ctx)}${field({ label: "Amount received in bank (₹)", name: "amount", required: true })}${field({ label: "Gateway fees (₹)", name: "fees", value: 0 })}${field({ label: "Date", name: "date", type: "date", value: clock.iso().slice(0, 10) })}${field({ label: "Settlement reference", name: "reference", required: true })}<div class="form-actions full"><button class="btn small primary" type="submit">Record settlement</button></div></form></section>` : ""}
</div>`, { sub: "Books post automatically from verified gateway webhooks, approved expenses and paid payroll.", actions: html`<a class="btn small" href="/admin/finance/export/payments.csv?from=${p.from}&to=${p.to}">Export payments</a><a class="btn small ghost" href="/admin/finance/export/ledger.csv?from=${p.from}&to=${p.to}">Export ledger</a>` });
  });

  r.post("/admin/finance/settlement", requireCap("accounting.write"), (ctx) => attempt(ctx, "/admin/finance", () => {
    const amount = parseMoney(ctx.str("amount"));
    if (amount <= 0) throw new Error("Enter the amount received.");
    recordSettlement(amount, parseMoney(ctx.str("fees")), ctx.str("date", 10) || clock.iso(), ctx.user!.id, ctx.str("reference", 80));
    return "Settlement recorded.";
  }));

  // ---- payments ----
  r.get("/admin/finance/payments", requireCap("finance.read"), (ctx) => {
    const status = ctx.query.get("status") ?? "";
    const q = (ctx.query.get("q") ?? "").trim();
    const pg = page(ctx);
    const rows = all<{ id: string; kind: string; amount: number; refunded_amount: number; status: string; method: string | null; provider: string; provider_payment_id: string; created_at: string; email: string; user_id: string }>(
      `SELECT p.*, u.email FROM payments p JOIN users u ON u.id = p.user_id WHERE 1 = 1 ${status ? "AND p.status = ?" : ""} ${q ? "AND (u.email LIKE ? OR p.provider_payment_id = ? OR p.id = ?)" : ""} ORDER BY p.created_at DESC LIMIT ${PAGE_SIZE + 1} OFFSET ${(pg - 1) * PAGE_SIZE}`,
      ...(status ? [status] : []), ...(q ? [`%${q}%`, q, q] : []));
    adminView(ctx, "finance", "Payments", html`${finTabs(ctx, "payments")}
<form class="toolbar" method="get"><div class="search-box"><input class="input" name="q" value="${q}" placeholder="Email or gateway payment id" aria-label="Search payments"></div>${field({ label: "Status", name: "status", type: "select", value: status, options: [["", "Any"], ["captured", "Captured"], ["refunded", "Refunded"], ["partially_refunded", "Partly refunded"], ["disputed", "Disputed"]] })}<button class="btn small">Filter</button></form>
${table(["Date", "Member", "For", "Amount", "Method", "Status", ""], rows.slice(0, PAGE_SIZE).map((x) => [fmtDateTime(x.created_at), html`<a href="/admin/members/${x.user_id}">${x.email}</a>`, x.kind, html`${money(x.amount)}${x.refunded_amount ? html`<span class="hint">−${money(x.refunded_amount)}</span>` : ""}`, x.method ?? "—", statusPill(x.status), html`<a class="btn small" href="/admin/finance/payments/${x.id}">Open</a>`]), { empty: "No payments." })}
<nav class="pager">${pg > 1 ? html`<a class="btn small ghost" href="?page=${pg - 1}&status=${status}&q=${encodeURIComponent(q)}">← Newer</a>` : html`<span></span>`}${rows.length > PAGE_SIZE ? html`<a class="btn small ghost" href="?page=${pg + 1}&status=${status}&q=${encodeURIComponent(q)}">Older →</a>` : ""}</nav>`);
  });

  r.get("/admin/finance/payments/:id", requireCap("finance.read", "refunds.request"), (ctx) => {
    const p = getPayment(ctx.params.id);
    if (!p) throw new HttpError(404, "Payment not found.");
    const inv = one<{ id: string; number: string }>("SELECT id, number FROM invoices WHERE payment_id = ?", p.id);
    const refunds = all<{ id: string; amount: number; reason: string; status: string; created_at: string }>("SELECT * FROM refunds WHERE payment_id = ? ORDER BY created_at DESC", p.id);
    const user = one<{ email: string }>("SELECT email FROM users WHERE id = ?", p.user_id)!;
    adminView(ctx, "finance", `Payment ${p.provider_payment_id}`, html`${finTabs(ctx, "payments")}
<div class="split"><section class="panel"><ul class="detail-list">
  <li><span>Amount</span>${money(p.amount, p.currency)} ${statusPill(p.status)}</li><li><span>Refunded</span>${money(p.refunded_amount, p.currency)}</li><li><span>Member</span><a href="/admin/members/${p.user_id}">${user.email}</a></li>
  <li><span>For</span>${p.kind}${p.subscription_id ? html` · <code>${p.subscription_id}</code>` : ""}${p.order_id ? html` · <a href="/admin/commerce/orders/${p.order_id}">order</a>` : ""}</li><li><span>Gateway</span>${p.provider} · ${p.method ?? "—"} · <code>${p.provider_payment_id}</code></li>
  <li><span>Date</span>${fmtDateTime(p.created_at)}</li>${inv ? html`<li><span>Invoice</span><a href="/admin/finance/invoices/${inv.id}" target="_blank">${inv.number}</a></li>` : ""}</ul></section>
  <section class="panel"><h2>Refunds</h2>${table(["Requested", "Amount", "Reason", "Status"], refunds.map((x) => [fmtDateTime(x.created_at), money(x.amount), x.reason, statusPill(x.status)]), { empty: "None." })}
  ${ctx.user!.caps.has("refunds.request") && p.amount > p.refunded_amount && p.status !== "disputed" ? html`<form method="post" action="/admin/finance/payments/${p.id}/refund" class="form-grid spaced">${csrf(ctx)}${field({ label: "Amount (₹)", name: "amount", value: (p.amount - p.refunded_amount) / 100 })}${field({ label: "Reason", name: "reason", required: true })}<div class="form-actions full"><button class="btn small" type="submit">Request refund</button></div></form>
    <p class="hint">Refunds over the request step need approval by someone with refunds.approve (two-person control). A full membership refund ends that membership's benefits.</p>` : ""}</section></div>`);
  });

  r.post("/admin/finance/payments/:id/refund", requireCap("refunds.request", "refunds.approve"), (ctx) => attempt(ctx, backTo(ctx, `/admin/finance/payments/${ctx.params.id}`), () => {
    if (!ctx.str("reason")) throw new Error("A reason is required.");
    requestRefund(ctx.params.id, parseMoney(ctx.str("amount")), ctx.str("reason", 300), ctx.user!.id);
    return "Refund requested — awaiting approval.";
  }));

  r.get("/admin/finance/refunds", requireCap("refunds.request", "refunds.approve", "finance.read"), (ctx) => {
    const rows = all<{ id: string; amount: number; reason: string; status: string; created_at: string; payment_id: string; email: string; requested_by: string | null; requester: string | null }>(
      "SELECT r.*, u.email, rp.display_name AS requester FROM refunds r JOIN payments p ON p.id = r.payment_id JOIN users u ON u.id = p.user_id LEFT JOIN user_profiles rp ON rp.user_id = r.requested_by ORDER BY r.status = 'requested' DESC, r.created_at DESC LIMIT 200");
    adminView(ctx, "finance", "Refunds", html`${finTabs(ctx, "refunds")}
${table(["Requested", "Member", "Amount", "Reason", "By", "Status", ""], rows.map((x) => [fmtDateTime(x.created_at), x.email, money(x.amount), x.reason, x.requester ?? "System", statusPill(x.status),
      x.status === "requested" && ctx.user!.caps.has("refunds.approve") ? (x.requested_by === ctx.user!.id ? html`<span class="hint">Needs a second approver</span>` : html`${postButton(ctx, `/admin/finance/refunds/${x.id}/approve`, "Approve & refund", { className: "btn small primary", confirm: `Refund ${money(x.amount)} to ${x.email}?` })} ${postButton(ctx, `/admin/finance/refunds/${x.id}/reject`, "Reject", { className: "btn small ghost" })}`) : html`<a class="text-link" href="/admin/finance/payments/${x.payment_id}">Payment</a>`]), { empty: "No refunds." })}`,
    { sub: "Refunds are executed through the gateway and recorded only when the gateway confirms them via webhook." });
  });

  r.post("/admin/finance/refunds/:id/approve", requireCap("refunds.approve"), async (ctx) => {
    const ref = one<{ requested_by: string | null }>("SELECT requested_by FROM refunds WHERE id = ?", ctx.params.id);
    if (ref?.requested_by === ctx.user!.id) { ctx.setFlash("A different person must approve a refund you requested.", "error"); return ctx.redirect("/admin/finance/refunds"); }
    try { await approveRefund(ctx.params.id, ctx.user!.id); ctx.setFlash("Refund sent to the gateway. It completes when the gateway confirms."); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); }
    ctx.redirect("/admin/finance/refunds");
  });
  r.post("/admin/finance/refunds/:id/reject", requireCap("refunds.approve"), (ctx) => attempt(ctx, "/admin/finance/refunds", () => { rejectRefund(ctx.params.id, ctx.user!.id); return "Refund rejected."; }));

  r.get("/admin/finance/invoices", requireCap("finance.read"), (ctx) => {
    const p = period(ctx);
    const rows = all<{ id: string; number: string; kind: string; subtotal: number; tax: number; total: number; issued_at: string; billing_email: string }>("SELECT * FROM invoices WHERE substr(issued_at, 1, 10) BETWEEN ? AND ? ORDER BY issued_at DESC LIMIT 500", p.from, p.to);
    const t = rows.reduce((s, x) => ({ sub: s.sub + x.subtotal, tax: s.tax + x.tax, total: s.total + x.total }), { sub: 0, tax: 0, total: 0 });
    adminView(ctx, "finance", "Invoices", html`${finTabs(ctx, "invoices")}${periodPicker(p, "/admin/finance/invoices")}
${table(["Number", "Date", "Billed to", "For", "Taxable", "GST", "Total", ""], [...rows.map((x) => [x.number, fmtDate(x.issued_at), x.billing_email || "—", x.kind, money(x.subtotal), money(x.tax), money(x.total), html`<a href="/admin/finance/invoices/${x.id}" target="_blank">Open</a>`]),
      ...(rows.length ? [[html`<strong>Total</strong>`, "", "", "", html`<strong>${money(t.sub)}</strong>`, html`<strong>${money(t.tax)}</strong>`, html`<strong>${money(t.total)}</strong>`, ""]] : [])], { empty: "No invoices in this period." })}`,
    { actions: html`<a class="btn small" href="/admin/finance/export/invoices.csv?from=${p.from}&to=${p.to}">Export GST register</a>` });
  });

  r.get("/admin/finance/invoices/:id", requireCap("finance.read"), (ctx) => {
    const inv = getInvoice(ctx.params.id);
    if (!inv) throw new HttpError(404, "Invoice not found.");
    ctx.html(erpBareDocument(ctx, `Invoice ${inv.number}`, invoiceDocument(inv)));
  });

  // ---- books ----
  r.get("/admin/finance/reports", requireCap("accounting.read"), (ctx) => {
    syncLedgerToBooks();
    const p = period(ctx);
    const pl = profitAndLoss(p.from, p.to);
    const gst = gstSummary(p.from, p.to);
    const bs = balances("0000-01-01", p.to);
    const group = (type: string) => bs.filter((b) => b.type === type && b.balance !== 0);
    const sum = (type: string) => group(type).reduce((s, b) => s + b.balance, 0);
    const retained = profitAndLoss("0000-01-01", p.to).net;
    const tb = balances(p.from, p.to).filter((b) => b.debit || b.credit);
    const plRows = (rows: typeof pl.income) => rows.map((b) => [html`${b.code} · ${b.name}`, moneyCell(b.balance)]);
    adminView(ctx, "finance", "Financial reports", html`${finTabs(ctx, "reports")}${periodPicker(p, "/admin/finance/reports")}
<div class="report-grid">
  <section class="panel report"><h2>Profit & loss <span class="hint inline">${p.label}</span></h2>
    <h3 class="section-sub">Income</h3>${table(["Account", "Amount"], plRows(pl.income), { empty: "No income." })}
    <h3 class="section-sub">Expenses</h3>${table(["Account", "Amount"], plRows(pl.expense), { empty: "No expenses." })}
    <div class="quote"><div class="quote-row"><span>Total income</span><span>${money(pl.totalIncome)}</span></div><div class="quote-row"><span>Total expenses</span><span>${money(pl.totalExpense)}</span></div><div class="quote-row total"><span>Net ${pl.net >= 0 ? "profit" : "loss"}</span><span>${moneyCell(pl.net)}</span></div></div></section>
  <section class="panel report"><h2>Balance sheet <span class="hint inline">as at ${fmtDate(p.to === "9999-12-31" ? clock.iso() : p.to)}</span></h2>
    <h3 class="section-sub">Assets</h3>${table(["Account", "Balance"], group("asset").map((b) => [`${b.code} · ${b.name}`, moneyCell(b.balance)]), { empty: "—" })}
    <h3 class="section-sub">Liabilities</h3>${table(["Account", "Balance"], group("liability").map((b) => [`${b.code} · ${b.name}`, moneyCell(b.balance)]), { empty: "—" })}
    <h3 class="section-sub">Equity</h3>${table(["Account", "Balance"], [...group("equity").map((b) => [`${b.code} · ${b.name}`, moneyCell(b.balance)]), ["Retained earnings", moneyCell(retained)]])}
    <div class="quote"><div class="quote-row"><span>Total assets</span><span>${money(sum("asset"))}</span></div><div class="quote-row total"><span>Liabilities + equity</span><span>${money(sum("liability") + sum("equity") + retained)}</span></div></div></section>
  <section class="panel report"><h2>GST summary <span class="hint inline">${p.label}</span></h2>
    <div class="quote"><div class="quote-row"><span>Output GST (collected)</span><span>${money(gst.output)}</span></div><div class="quote-row"><span>Input tax credit</span><span>− ${money(gst.input)}</span></div><div class="quote-row total"><span>Net GST payable</span><span>${moneyCell(gst.payable)}</span></div></div>
    <p class="hint">Indicative only. File GSTR-1/3B with your CA using the GST register export.</p></section>
  <section class="panel report"><h2>Trial balance <span class="hint inline">${p.label}</span></h2>${table(["Account", "Debit", "Credit"], [...tb.map((b) => [`${b.code} · ${b.name}`, money(b.debit), money(b.credit)]), [html`<strong>Totals</strong>`, html`<strong>${money(tb.reduce((s, b) => s + b.debit, 0))}</strong>`, html`<strong>${money(tb.reduce((s, b) => s + b.credit, 0))}</strong>`]])}</section>
</div>`, { actions: html`<a class="btn small" href="/admin/finance/export/pl.csv?from=${p.from}&to=${p.to}">Export P&L</a><button class="btn small ghost" type="button" data-print>Print</button>` });
  });

  r.get("/admin/finance/journal", requireCap("accounting.read"), (ctx) => {
    syncLedgerToBooks();
    const pg = page(ctx);
    const source = ctx.query.get("source") ?? "";
    const entries = all<{ id: string; number: string; entry_date: string; memo: string; source: string; total: number }>(
      `SELECT j.*, (SELECT SUM(debit) FROM journal_lines l WHERE l.entry_id = j.id) AS total FROM journal_entries j ${source ? "WHERE j.source = ?" : ""} ORDER BY j.entry_date DESC, j.number DESC LIMIT ${PAGE_SIZE + 1} OFFSET ${(pg - 1) * PAGE_SIZE}`, ...(source ? [source] : []));
    const accounts = listAccounts().filter((a) => a.active);
    const opts = [["", "—"], ...accounts.map((a) => [a.code, `${a.code} · ${a.name}`] as [string, string])] as [string, string][];
    adminView(ctx, "finance", "Journal", html`${finTabs(ctx, "journal")}
<div class="filter-row spaced">${[["", "All"], ["gateway", "Gateway"], ["expense", "Expenses"], ["payroll", "Payroll"], ["settlement", "Settlements"], ["manual", "Manual"]].map(([k, l]) => html`<a class="filter-chip ${source === k ? "active" : ""}" href="/admin/finance/journal${k ? `?source=${k}` : ""}">${l}</a>`)}</div>
${table(["No.", "Date", "Memo", "Source", "Amount", ""], entries.slice(0, PAGE_SIZE).map((e) => [e.number, fmtDate(e.entry_date), e.memo, pill(e.source, e.source === "manual" ? "warn" : "info"), money(e.total ?? 0), html`<details><summary class="text-link">Lines</summary>${table(["Account", "Dr", "Cr"], all<{ account_code: string; debit: number; credit: number; name: string }>("SELECT l.*, a.name FROM journal_lines l JOIN accounts a ON a.code = l.account_code WHERE l.entry_id = ?", e.id).map((l) => [`${l.account_code} ${l.name}`, l.debit ? money(l.debit) : "", l.credit ? money(l.credit) : ""]))}</details>`]), { empty: "No entries." })}
<nav class="pager">${pg > 1 ? html`<a class="btn small ghost" href="?page=${pg - 1}&source=${source}">← Newer</a>` : html`<span></span>`}${entries.length > PAGE_SIZE ? html`<a class="btn small ghost" href="?page=${pg + 1}&source=${source}">Older →</a>` : ""}</nav>
${ctx.user!.caps.has("accounting.write") ? html`<form class="panel" method="post" action="/admin/finance/journal" data-journal>${csrf(ctx)}<h2>Manual journal entry</h2>
  <div class="form-grid">${field({ label: "Date", name: "date", type: "date", value: clock.iso().slice(0, 10), required: true })}${field({ label: "Memo", name: "memo", required: true })}</div>
  <div class="table-wrap"><table class="data-table journal-lines"><thead><tr><th>Account</th><th>Debit (₹)</th><th>Credit (₹)</th></tr></thead><tbody>
  ${[0, 1, 2, 3].map((i) => html`<tr><td>${field({ label: `Line ${i + 1} account`, name: `acct_${i}`, type: "select", options: opts })}</td><td><input class="input" name="dr_${i}" inputmode="decimal" aria-label="Debit"></td><td><input class="input" name="cr_${i}" inputmode="decimal" aria-label="Credit"></td></tr>`)}
  </tbody><tfoot><tr><td>Totals</td><td data-journal-dr>₹0</td><td data-journal-cr>₹0</td></tr></tfoot></table></div>
  <div class="form-actions"><span class="hint" data-journal-state>Debits must equal credits.</span><button class="btn primary small" type="submit">Post entry</button></div></form>` : ""}`, { sub: "Every posting is double-entry and immutable; correct mistakes with a reversing entry." });
  });

  r.post("/admin/finance/journal", requireCap("accounting.write"), (ctx) => attempt(ctx, "/admin/finance/journal", () => {
    const lines: Line[] = [];
    for (let i = 0; i < 4; i++) {
      const account = ctx.str(`acct_${i}`, 10);
      const debit = parseMoney(ctx.str(`dr_${i}`)), credit = parseMoney(ctx.str(`cr_${i}`));
      if (account && (debit || credit)) lines.push({ account, debit, credit });
    }
    if (lines.length < 2) throw new Error("An entry needs at least two lines.");
    const id = postJournal({ date: ctx.str("date", 10) || clock.iso(), memo: ctx.str("memo", 200) || "Manual entry", source: "manual", lines, actorId: ctx.user!.id });
    audit(ctx.user!.id, "accounting.journal_posted", { type: "journal", id }, { after: lines });
    return "Entry posted.";
  }));

  r.get("/admin/finance/accounts", requireCap("accounting.read"), (ctx) => {
    syncLedgerToBooks();
    const b = balances();
    adminView(ctx, "finance", "Chart of accounts", html`${finTabs(ctx, "accounts")}
${["asset", "liability", "equity", "income", "expense"].map((type) => html`<section class="panel"><h2>${type[0].toUpperCase() + type.slice(1)}s</h2>${table(["Code", "Account", "Debits", "Credits", "Balance"], b.filter((x) => x.type === type).map((x) => [x.code, x.name, money(x.debit), money(x.credit), moneyCell(x.balance)]))}</section>`)}
${ctx.user!.caps.has("accounting.write") ? html`<form class="panel form-grid" method="post" action="/admin/finance/accounts">${csrf(ctx)}<h2 class="full">Add account</h2>${field({ label: "Code", name: "code", required: true, pattern: "\\d{4}" })}${field({ label: "Name", name: "name", required: true })}${field({ label: "Type", name: "type", type: "select", options: ["asset", "liability", "equity", "income", "expense"] })}<div class="form-actions"><button class="btn small primary" type="submit">Add</button></div></form>` : ""}`);
  });

  r.post("/admin/finance/accounts", requireCap("accounting.write"), (ctx) => attempt(ctx, "/admin/finance/accounts", () => {
    const code = ctx.str("code", 4);
    if (!/^\d{4}$/.test(code)) throw new Error("Codes are four digits.");
    if (one("SELECT 1 FROM accounts WHERE code = ?", code)) throw new Error("That code exists.");
    insert("accounts", { code, name: ctx.str("name", 80), type: ["asset", "liability", "equity", "income", "expense"].includes(ctx.str("type")) ? ctx.str("type") : "expense", system: 0, active: 1 });
    audit(ctx.user!.id, "accounting.account_added", { type: "account", id: code });
    return "Account added.";
  }));

  // ---- expenses ----
  r.get("/admin/finance/expenses", requireCap("expenses.submit", "expenses.approve", "accounting.read"), (ctx) => {
    const canApprove = ctx.user!.caps.has("expenses.approve");
    const status = ctx.query.get("status") ?? "";
    const rows = all<ExpenseRow & { account_name: string; vendor_name: string | null; submitter: string | null }>(
      `SELECT e.*, a.name AS account_name, v.name AS vendor_name, p.display_name AS submitter FROM expenses e JOIN accounts a ON a.code = e.account_code LEFT JOIN vendors v ON v.id = e.vendor_id LEFT JOIN user_profiles p ON p.user_id = e.submitted_by
        WHERE 1 = 1 ${canApprove || ctx.user!.caps.has("accounting.read") ? "" : "AND e.submitted_by = ?"} ${status ? "AND e.status = ?" : ""} ORDER BY e.created_at DESC LIMIT 200`,
      ...(canApprove || ctx.user!.caps.has("accounting.read") ? [] : [ctx.user!.id]), ...(status ? [status] : []));
    const vendors = all<{ id: string; name: string }>("SELECT id, name FROM vendors ORDER BY name");
    const expenseAccounts = listAccounts().filter((a) => a.type === "expense" && a.active);
    adminView(ctx, "finance", "Expenses", html`${finTabs(ctx, "expenses")}
<div class="filter-row spaced">${["", "submitted", "approved", "paid", "rejected"].map((s) => html`<a class="filter-chip ${status === s ? "active" : ""}" href="/admin/finance/expenses${s ? `?status=${s}` : ""}">${s || "All"}</a>`)}</div>
${table(["No.", "Date", "Description", "Category", "Vendor", "Amount", "Receipt", "Status", ""], rows.map((e) => [e.number, fmtDate(e.incurred_on), html`${e.description}<span class="hint">by ${e.submitter ?? "—"}</span>`, e.account_name, e.vendor_name ?? "—", html`${money(e.amount)}${e.gst ? html`<span class="hint">GST ${money(e.gst)}</span>` : ""}`,
      e.receipt_media_id ? html`<a href="${mediaUrlById(e.receipt_media_id)}" target="_blank">View</a>` : "—", statusPill(e.status),
      canApprove ? html`${e.status === "submitted" && e.submitted_by !== ctx.user!.id ? postButton(ctx, `/admin/finance/expenses/${e.id}/approve`, "Approve", { className: "btn small primary" }) : ""}${e.status === "approved" ? postButton(ctx, `/admin/finance/expenses/${e.id}/pay`, "Mark paid", { className: "btn small" }) : ""}${["submitted", "approved"].includes(e.status) ? postButton(ctx, `/admin/finance/expenses/${e.id}/reject`, "Reject", { className: "btn small ghost" }) : ""}` : ""]), { empty: "No expenses." })}
<form class="panel" method="post" action="/admin/finance/expenses">${csrf(ctx)}<h2>Submit an expense</h2><div class="form-grid">
  ${field({ label: "Description", name: "description", required: true, full: true })}
  ${field({ label: "Category", name: "account_code", type: "select", options: expenseAccounts.map((a) => [a.code, a.name] as [string, string]) })}
  ${field({ label: "Vendor", name: "vendor_id", type: "select", options: [["", "—"], ...vendors.map((v) => [v.id, v.name] as [string, string])] })}
  ${field({ label: "Or new vendor name", name: "new_vendor" })}${field({ label: "Vendor GSTIN", name: "gstin" })}
  ${field({ label: "Total amount incl. GST (₹)", name: "amount", required: true })}${field({ label: "GST included (₹)", name: "gst", value: 0 })}
  ${field({ label: "Date incurred", name: "incurred_on", type: "date", value: clock.iso().slice(0, 10), required: true })}
  ${mediaField({ name: "receipt_media_id", label: "Receipt (photo or scan)", folder: "Receipts" })}
</div><div class="form-actions"><button class="btn primary small" type="submit">Submit for approval</button></div></form>`, { sub: "Two-person control: expenses are approved by someone other than the submitter and post to the books when paid." });
  });

  r.post("/admin/finance/expenses", requireCap("expenses.submit", "expenses.approve"), (ctx) => attempt(ctx, "/admin/finance/expenses", () => {
    let vendorId = ctx.str("vendor_id", 60) || null;
    if (!vendorId && ctx.str("new_vendor")) {
      vendorId = newId("vnd");
      insert("vendors", { id: vendorId, name: ctx.str("new_vendor", 120), gstin: ctx.str("gstin", 20), created_at: clock.iso() });
    }
    const amount = parseMoney(ctx.str("amount")), gst = parseMoney(ctx.str("gst"));
    if (gst > amount) throw new Error("GST can't exceed the total.");
    submitExpense({ accountCode: ctx.str("account_code", 4), vendorId, description: ctx.str("description", 300), amount, gst, incurredOn: ctx.str("incurred_on", 10) || clock.iso().slice(0, 10), receiptMediaId: ctx.str("receipt_media_id", 60) || null, actorId: ctx.user!.id });
    return "Expense submitted for approval.";
  }));

  for (const action of ["approve", "reject", "pay"] as const) {
    r.post(`/admin/finance/expenses/:id/${action}`, requireCap("expenses.approve"), (ctx) => attempt(ctx, "/admin/finance/expenses", () => { decideExpense(ctx.params.id, action, ctx.user!.id); return { approve: "Approved.", reject: "Rejected.", pay: "Marked paid and posted to the books." }[action]; }));
  }

  r.get("/admin/finance/webhooks", requireCap("finance.read"), (ctx) => {
    const rows = all<{ provider: string; event_id: string; type: string; status: string; attempts: number; error: string | null; received_at: string; payload: string }>("SELECT * FROM provider_events ORDER BY received_at DESC LIMIT 200");
    adminView(ctx, "finance", "Gateway event log", html`${finTabs(ctx, "webhooks")}
${table(["Received", "Provider", "Event", "Status", "Attempts", "Note", ""], rows.map((x) => [fmtDateTime(x.received_at), x.provider, html`<code>${x.type}</code><span class="hint">${x.event_id}</span>`, statusPill(x.status === "ignored" ? "dismissed" : x.status, x.status), x.attempts, x.error ?? "",
      html`<details><summary class="text-link">Payload</summary><pre class="json">${JSON.stringify(parseJson(x.payload, {}), null, 2).slice(0, 4000)}</pre></details>`]), { empty: "No gateway events yet." })}`,
    { sub: "Only signature-verified events are processed; duplicates are acknowledged without effect." });
  });

  // ---- exports ----
  const csv = (ctx: Context, name: string, rows: unknown[][]) => {
    audit(ctx.user!.id, "finance.exported", { type: "export", id: name }, { ip: ctx.ip });
    ctx.send(200, toCsv(rows), "text/csv; charset=utf-8", { "Content-Disposition": `attachment; filename="kuhu-${name}-${clock.iso().slice(0, 10)}.csv"`, "Cache-Control": "no-store" });
  };
  const range = (ctx: Context) => [ctx.query.get("from") ?? "0000-01-01", ctx.query.get("to") ?? "9999-12-31"] as const;
  r.get("/admin/finance/export/payments.csv", requireCap("finance.read"), (ctx) => {
    const [f, t] = range(ctx);
    csv(ctx, "payments", [["date", "payment_id", "gateway_id", "member", "kind", "method", "amount", "refunded", "status"], ...all<Record<string, string | number>>("SELECT p.created_at, p.id, p.provider_payment_id, u.email, p.kind, p.method, p.amount, p.refunded_amount, p.status FROM payments p JOIN users u ON u.id = p.user_id WHERE substr(p.created_at, 1, 10) BETWEEN ? AND ? ORDER BY p.created_at", f, t).map((x) => [x.created_at, x.id, x.provider_payment_id, x.email, x.kind, x.method, Number(x.amount) / 100, Number(x.refunded_amount) / 100, x.status])]);
  });
  r.get("/admin/finance/export/ledger.csv", requireCap("finance.read"), (ctx) => {
    const [f, t] = range(ctx);
    csv(ctx, "ledger", [["date", "ledger", "type", "amount", "payment_id"], ...all<Record<string, string | number>>("SELECT created_at, ledger, entry_type, amount, payment_id FROM ledger_entries WHERE substr(created_at, 1, 10) BETWEEN ? AND ? ORDER BY created_at", f, t).map((x) => [x.created_at, x.ledger, x.entry_type, Number(x.amount) / 100, x.payment_id])]);
  });
  r.get("/admin/finance/export/invoices.csv", requireCap("finance.read"), (ctx) => {
    const [f, t] = range(ctx);
    csv(ctx, "gst-register", [["invoice", "date", "billed_to", "kind", "taxable_value", "gst", "total"], ...all<Record<string, string | number>>("SELECT number, issued_at, billing_email, kind, subtotal, tax, total FROM invoices WHERE substr(issued_at, 1, 10) BETWEEN ? AND ? ORDER BY issued_at", f, t).map((x) => [x.number, String(x.issued_at).slice(0, 10), x.billing_email, x.kind, Number(x.subtotal) / 100, Number(x.tax) / 100, Number(x.total) / 100])]);
  });
  r.get("/admin/finance/export/pl.csv", requireCap("accounting.read"), (ctx) => {
    const [f, t] = range(ctx);
    const pl = profitAndLoss(f, t);
    csv(ctx, "profit-and-loss", [["section", "code", "account", "amount"], ...pl.income.map((b) => ["Income", b.code, b.name, b.balance / 100]), ...pl.expense.map((b) => ["Expense", b.code, b.name, b.balance / 100]), ["Net", "", "", pl.net / 100]]);
  });

  void addDays; void (null as unknown as SafeHtml);
}
