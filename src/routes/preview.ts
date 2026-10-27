import { erpUrl } from "../config.ts";
import { HttpError, safeNext, type Router } from "../lib/http.ts";
import { readPreview } from "../domain/preview.ts";

/** Member-site side of ERP previews: redeems a signed pass and sets a short-lived preview cookie. */
export function registerPreview(r: Router) {
  r.get("/preview/exit", (ctx) => {
    ctx.clearCookie("kuhu_site_preview");
    ctx.clearCookie("kuhu_preview_plan");
    ctx.redirect(ctx.query.get("to") === "erp" ? erpUrl("/admin/plans") : "/");
  });

  r.get("/preview/:token", (ctx) => {
    const claim = readPreview(ctx.params.token);
    if (!claim) throw new HttpError(403, "This preview link has expired. Open a new preview from the ERP.");
    if (claim.k === "site") {
      ctx.setCookie("kuhu_site_preview", ctx.params.token, { maxAgeSec: 30 * 60 });
      const to = safeNext(ctx.query.get("to"), "/");
      return ctx.redirect(`${to}${to.includes("?") ? "&" : "?"}preview=1`);
    }
    if (!ctx.user) return ctx.redirect(`/enter?next=${encodeURIComponent(ctx.path)}`);
    if (ctx.user.id !== claim.u || !ctx.user.caps.has("members.impersonate")) throw new HttpError(403, "This preview pass belongs to another staff account.");
    ctx.setCookie("kuhu_preview_plan", claim.p ?? "", { maxAgeSec: 30 * 60 });
    ctx.redirect("/home");
  });
}

export const sitePreviewActive = (cookie: string | undefined) => readPreview(cookie)?.k === "site";
