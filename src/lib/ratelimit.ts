/** Fixed-window in-memory rate limiter. Swap for Redis when running more than one instance. */
const buckets = new Map<string, { count: number; reset: number }>();

export function hit(key: string, max: number, windowMs: number): { ok: boolean; retryAfterSec: number } {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.count++;
  return { ok: b.count <= max, retryAfterSec: Math.ceil((b.reset - now) / 1000) };
}

export function resetRateLimits() { buckets.clear(); }

setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 60_000).unref();
