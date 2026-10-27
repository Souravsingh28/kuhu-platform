import { insert } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { newId } from "../lib/security.ts";

const enc = (v: unknown) => (v === undefined ? null : JSON.stringify(v));

/** Append-only audit trail for every administrative change (§16). */
export function audit(
  actorId: string | null,
  action: string,
  target: { type: string; id?: string | null },
  extra: { before?: unknown; after?: unknown; meta?: unknown; ip?: string } = {},
) {
  insert("audit_logs", {
    id: newId("aud"),
    actor_id: actorId,
    action,
    target_type: target.type,
    target_id: target.id ?? null,
    before: enc(extra.before),
    after: enc(extra.after),
    meta: enc(extra.meta),
    ip: extra.ip ?? null,
    created_at: clock.iso(),
  });
}
