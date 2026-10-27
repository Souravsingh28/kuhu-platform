import { config } from "../config.ts";
import { clock } from "../lib/clock.ts";
import { hmacHex, safeEqual } from "../lib/security.ts";

/**
 * Signed, short-lived preview passes issued by the ERP and redeemed on the member site,
 * which runs on a different origin and does not share the ERP's session.
 */
export interface PreviewClaim { k: "site" | "plan"; p?: string; u: string; exp: number }

const sign = (body: string) => hmacHex(config.appSecret, `preview:${body}`).slice(0, 40);

export function issuePreview(kind: PreviewClaim["k"], userId: string, planId?: string, minutes = 30): string {
  const body = Buffer.from(JSON.stringify({ k: kind, p: planId, u: userId, exp: clock.ms() + minutes * 60_000 } satisfies PreviewClaim)).toString("base64url");
  return `${body}.${sign(body)}`;
}

export function readPreview(token: string | undefined): PreviewClaim | null {
  if (!token || token.length > 600) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig || !safeEqual(sign(body), sig)) return null;
  try {
    const claim = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as PreviewClaim;
    return claim.exp > clock.ms() ? claim : null;
  } catch { return null; }
}
