import type { Context } from "../lib/http.ts";
import { html, raw, type SafeHtml } from "../lib/html.ts";
import { money } from "../lib/format.ts";
import { AVATARS } from "../domain/users.ts";

export const csrf = (ctx: Context) => html`<input type="hidden" name="_csrf" value="${ctx.csrfToken}">`;

export function hero(eyebrow: string, title: string | SafeHtml, lead?: string | SafeHtml | null, actions?: SafeHtml | null, compact = true) {
  return html`<section class="hero ${compact ? "compact" : ""} container" data-reveal>
    <span class="eyebrow">${eyebrow}</span>
    <h1 class="page-title">${title}</h1>
    ${lead ? html`<p>${lead}</p>` : ""}
    ${actions ? html`<div class="hero-actions">${actions}</div>` : ""}
  </section>`;
}

export function pageHead(title: string, sub?: string | SafeHtml | null, actions?: SafeHtml | null) {
  return html`<div class="page-head"><div><h1>${title}</h1>${sub ? html`<p>${sub}</p>` : ""}</div>${actions ? html`<div class="page-actions">${actions}</div>` : ""}</div>`;
}

export interface CardOpts { image?: SafeHtml | string; symbol?: string; title: string; href?: string; meta?: (string | SafeHtml)[]; body?: string | SafeHtml; actions?: SafeHtml; badge?: string; locked?: boolean; className?: string }
export function card(o: CardOpts) {
  const title = o.href ? html`<a class="card-link" href="${o.href}">${o.title}</a>` : o.title;
  return html`<article class="card ${o.locked ? "is-locked" : ""} ${o.className ?? ""}" data-reveal>
    <div class="card-visual ${o.image ? "has-image" : ""}">${o.image ?? ""}<span class="card-symbol" aria-hidden="true">${o.symbol ?? "○"}</span>${o.badge ? html`<span class="card-badge">${o.badge}</span>` : ""}${o.locked ? html`<span class="card-lock" aria-label="Locked">Members</span>` : ""}</div>
    <div class="card-content">
      <h3>${title}</h3>
      ${o.meta?.length ? html`<div class="card-meta">${o.meta.map((m) => html`<span>${m}</span>`)}</div>` : ""}
      ${o.body ? html`<p>${o.body}</p>` : ""}
      ${o.actions ? html`<div class="card-actions">${o.actions}</div>` : ""}
    </div>
  </article>`;
}

const TONES: Record<string, string> = {
  active: "ok", published: "ok", confirmed: "ok", captured: "ok", paid: "ok", fulfilled: "ok", delivered: "ok", visible: "ok", resolved: "ok", processed: "ok", completed: "ok", actioned: "ok", overturned: "ok", clean: "ok", open: "warn",
  trialing: "info", scheduled: "info", in_review: "info", in_progress: "info", shipped: "info", waitlisted: "info", invited: "info", approved: "info", requested: "warn",
  past_due: "warn", pending: "warn", pending_review: "warn", masked: "warn", draft: "muted", partially_refunded: "warn", upheld: "muted",
  canceled: "bad", expired: "muted", refunded: "bad", disputed: "bad", failed: "bad", removed: "bad", archived: "muted", dismissed: "muted", rejected: "bad", suspended: "bad", erased: "muted", closed: "muted",
};
export const pill = (text: string, tone = "muted") => html`<span class="pill pill-${tone}">${text}</span>`;
export const statusPill = (status: string, label?: string) => pill(label ?? status.replace(/_/g, " "), TONES[status] ?? "muted");

export const emptyState = (text: string, action?: SafeHtml) => html`<div class="empty-state">${text}${action ? html`<div class="empty-action">${action}</div>` : ""}</div>`;

export function avatar(key: string, name: string, size: "sm" | "md" | "lg" = "md", photo?: string | null) {
  if (photo) return html`<span class="avatar avatar-${size} has-photo" title="${name}" aria-hidden="true"><img src="${photo}" alt="" loading="lazy"></span>`;
  return html`<span class="avatar avatar-${size}" title="${name}" aria-hidden="true">${AVATARS[key] ?? name.slice(0, 1).toUpperCase()}</span>`;
}

export interface FieldOpts {
  label: string; name: string; type?: string; value?: string | number | null; required?: boolean; hint?: string | SafeHtml;
  options?: (string | [string, string])[]; full?: boolean; rows?: number; placeholder?: string; autocomplete?: string;
  min?: string | number; max?: string | number; step?: string; id?: string; maxlength?: number; pattern?: string; readonly?: boolean;
}
export function field(o: FieldOpts) {
  const id = o.id ?? `f-${o.name.replace(/[^\w-]/g, "")}`;
  const val = o.value ?? "";
  const common = { id, name: o.name };
  let control: SafeHtml;
  if (o.type === "textarea") {
    control = html`<textarea id="${common.id}" name="${common.name}" rows="${o.rows ?? 5}" ${o.required ? raw("required") : ""} ${o.maxlength ? raw(`maxlength="${o.maxlength}"`) : ""} placeholder="${o.placeholder ?? ""}">${val}</textarea>`;
  } else if (o.type === "select") {
    control = html`<select id="${common.id}" name="${common.name}" ${o.required ? raw("required") : ""}>${(o.options ?? []).map((opt) => {
      const [v, l] = Array.isArray(opt) ? opt : [opt, opt];
      return html`<option value="${v}" ${String(val) === v ? raw("selected") : ""}>${l}</option>`;
    })}</select>`;
  } else {
    control = html`<input id="${common.id}" name="${common.name}" type="${o.type ?? "text"}" value="${val}" ${o.required ? raw("required") : ""}
      ${o.placeholder ? html`placeholder="${o.placeholder}"` : ""} ${o.autocomplete ? html`autocomplete="${o.autocomplete}"` : ""}
      ${o.min !== undefined ? html`min="${o.min}"` : ""} ${o.max !== undefined ? html`max="${o.max}"` : ""} ${o.step ? html`step="${o.step}"` : ""}
      ${o.maxlength ? html`maxlength="${o.maxlength}"` : ""} ${o.pattern ? html`pattern="${o.pattern}"` : ""} ${o.readonly ? raw("readonly") : ""}>`;
  }
  return html`<div class="field ${o.full ? "full" : ""}"><label for="${id}">${o.label}</label>${control}${o.hint ? html`<span class="hint">${o.hint}</span>` : ""}</div>`;
}

export function checkbox(name: string, label: string | SafeHtml, checked: boolean, opts: { value?: string; hint?: string; required?: boolean } = {}) {
  return html`<label class="check"><input type="checkbox" name="${name}" value="${opts.value ?? "1"}" ${checked ? raw("checked") : ""} ${opts.required ? raw("required") : ""}><span>${label}${opts.hint ? html`<small>${opts.hint}</small>` : ""}</span></label>`;
}

export function table(headers: (string | SafeHtml)[], rows: unknown[][], opts: { empty?: string; className?: string } = {}) {
  if (!rows.length) return emptyState(opts.empty ?? "Nothing here yet.");
  return html`<div class="table-wrap"><table class="data-table ${opts.className ?? ""}"><thead><tr>${headers.map((h) => html`<th scope="col">${h}</th>`)}</tr></thead>
    <tbody>${rows.map((r) => html`<tr>${r.map((c) => html`<td>${c}</td>`)}</tr>`)}</tbody></table></div>`;
}

export function tabs(items: { href: string; label: string; active: boolean; count?: number }[]) {
  return html`<nav class="tabs" aria-label="Sections">${items.map((t) => html`<a href="${t.href}" class="${t.active ? "active" : ""}" ${t.active ? raw('aria-current="page"') : ""}>${t.label}${t.count ? html` <span class="count">${t.count}</span>` : ""}</a>`)}</nav>`;
}

/** A form that POSTs with CSRF protection; optional confirm prompt (progressively enhanced). */
export function postButton(ctx: Context, action: string, label: string, opts: { className?: string; confirm?: string; fields?: Record<string, string>; disabled?: boolean } = {}) {
  return html`<form method="post" action="${action}" class="inline-form" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ""}>${csrf(ctx)}${Object.entries(opts.fields ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}<button class="${opts.className ?? "btn small"}" type="submit" ${opts.disabled ? raw("disabled") : ""}>${label}</button></form>`;
}

export function stat(value: string | number, label: string, opts: { count?: boolean; hint?: string } = {}) {
  return html`<div class="stat" data-reveal><strong ${opts.count && typeof value === "number" ? html`data-count="${value}"` : ""}>${value}</strong><span>${label}</span>${opts.hint ? html`<small>${opts.hint}</small>` : ""}</div>`;
}

export function priceLine(monthly: number, annual: number, currency = "INR") {
  const saving = monthly * 12 - annual;
  return html`<div class="price"><span class="price-amount" data-monthly="${money(monthly, currency)}" data-annual="${money(annual, currency)}">${money(monthly, currency)}</span><span class="price-period" data-monthly="/ month" data-annual="/ year">/ month</span></div>
    <p class="price-alt">or ${money(annual, currency)} a year${saving > 0 ? html` — save ${money(saving, currency)}` : ""}</p>`;
}

export const backLink = (href: string, label: string) => html`<a class="back-link" href="${href}">← ${label}</a>`;

export function paginate(base: string, page: number, hasMore: boolean) {
  if (page <= 1 && !hasMore) return "";
  const sep = base.includes("?") ? "&" : "?";
  return html`<nav class="pager">${page > 1 ? html`<a class="btn small ghost" href="${base}${sep}page=${page - 1}">← Newer</a>` : html`<span></span>`}${hasMore ? html`<a class="btn small ghost" href="${base}${sep}page=${page + 1}">Older →</a>` : ""}</nav>`;
}
