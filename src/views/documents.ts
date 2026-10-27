import { one, parseJson } from "../db/index.ts";
import { fmtDate, money } from "../lib/format.ts";
import { html, type SafeHtml } from "../lib/html.ts";
import { getSetting } from "../domain/settings.ts";

export interface InvoiceRow {
  id: string; user_id: string; number: string; lines: string; subtotal: number; discount: number; tax: number; total: number;
  currency: string; billing_name: string; billing_email: string; issued_at: string; kind: string;
}

export const getInvoice = (id: string) => one<InvoiceRow>("SELECT * FROM invoices WHERE id = ?", id);

/** Printable GST invoice, shared by the member billing centre and the ERP. */
export function invoiceDocument(inv: InvoiceRow): SafeHtml {
  const lines = parseJson<{ description: string; amount: number }[]>(inv.lines, []);
  const gst = getSetting("gst_number");
  return html`<div class="invoice">
  <header class="invoice-head"><div><img src="/static/images/logo.png" alt="KUHU" width="84" height="84"><p>${getSetting("legal_entity")}${gst ? html`<br>GSTIN ${gst}` : ""}</p></div>
    <div class="invoice-meta"><h2>Tax invoice</h2><p>${inv.number}<br>${fmtDate(inv.issued_at)}</p></div></header>
  <p class="invoice-to"><strong>Billed to</strong><br>${inv.billing_name}<br>${inv.billing_email}</p>
  <table class="data-table"><thead><tr><th>Description</th><th>Amount</th></tr></thead><tbody>${lines.map((l) => html`<tr><td>${l.description}</td><td>${l.amount < 0 ? `− ${money(-l.amount, inv.currency)}` : money(l.amount, inv.currency)}</td></tr>`)}</tbody>
  <tfoot><tr><td>Taxable value</td><td>${money(inv.subtotal, inv.currency)}</td></tr><tr><td>GST</td><td>${money(inv.tax, inv.currency)}</td></tr><tr class="total"><td>Total paid</td><td>${money(inv.total, inv.currency)}</td></tr></tfoot></table>
  <p class="hint">Thank you for being part of KUHU. Questions about this invoice: ${getSetting("support_email")}.</p>
  <button class="btn small no-print" type="button" data-print>Print</button>
</div>`;
}
