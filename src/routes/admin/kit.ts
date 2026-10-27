import type { Context } from "../../lib/http.ts";
import { html, type SafeHtml } from "../../lib/html.ts";
import { erpPage } from "../../views/erp.ts";
import { pageHead } from "../../views/ui.ts";

export function adminView(ctx: Context, active: string, title: string, body: SafeHtml, opts: { sub?: string | SafeHtml | null; actions?: SafeHtml | null; scripts?: string[] } = {}) {
  ctx.html(erpPage(ctx, { title, active, scripts: opts.scripts }, html`${pageHead(title, opts.sub ?? null, opts.actions ?? null)}${body}`));
}

/** Flash + redirect helper for admin POST handlers that may throw domain errors. */
export function attempt(ctx: Context, back: string, fn: () => string | void) {
  try {
    const msg = fn();
    if (!ctx.sent) { if (msg) ctx.setFlash(msg); ctx.redirect(back); }
  } catch (e) {
    ctx.setFlash((e as Error).message, "error");
    ctx.redirect(back);
  }
}

export const page = (ctx: Context) => Math.max(1, Number(ctx.query.get("page") ?? 1) || 1);
export const PAGE_SIZE = 25;
export const backTo = (ctx: Context, fallback: string) => {
  const b = ctx.str("back", 300);
  return b.startsWith("/admin") ? b : fallback;
};
