import { HttpError, type Router } from "../lib/http.ts";
import { getCheckout } from "../domain/payments.ts";
import { unreadCount } from "../domain/notify.ts";
import { ent, requireUser } from "./guards.ts";

export function registerApi(r: Router) {
  r.get("/api/health", (ctx) => ctx.json({ ok: true }));

  r.get("/api/me", requireUser, (ctx) => {
    const u = ctx.user!;
    ctx.json({ id: u.id, displayName: u.displayName, avatar: u.avatar, emailVerified: u.emailVerified, onboarded: u.onboarded, roles: u.roles, unread: unreadCount(u.id) });
  });

  /** The frontend renders modules from this; the server enforces the same policy independently. */
  r.get("/api/me/entitlements", requireUser, (ctx) => {
    const e = ent(ctx);
    ctx.json({ membership: e.membership, features: e.features, suspended: e.suspended });
  });

  r.get("/api/checkout/:id", requireUser, (ctx) => {
    const cs = getCheckout(ctx.params.id);
    if (!cs || cs.user_id !== ctx.user!.id) throw new HttpError(404, "Not found.");
    ctx.json({ id: cs.id, status: cs.status, kind: cs.kind });
  });
}
