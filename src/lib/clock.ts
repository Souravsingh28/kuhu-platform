/**
 * Single source of "now" for the whole platform. Development tools and tests can move the
 * clock forward to exercise renewals, expiry and scheduled publishing without waiting.
 */
let offsetMs = Number(process.env.KUHU_CLOCK_OFFSET_MS ?? 0);

export const clock = {
  ms: () => Date.now() + offsetMs,
  now: () => new Date(Date.now() + offsetMs),
  iso: () => new Date(Date.now() + offsetMs).toISOString(),
  offset: () => offsetMs,
  advance(ms: number) { offsetMs += ms; },
  reset() { offsetMs = 0; },
};

export const DAY = 86_400_000;

export const addMs = (iso: string | Date, ms: number) => new Date(new Date(iso).getTime() + ms).toISOString();
export const addDays = (iso: string | Date, days: number) => addMs(iso, days * DAY);

export function addInterval(iso: string | Date, interval: "month" | "year", n = 1): string {
  const d = new Date(iso);
  if (interval === "year") d.setUTCFullYear(d.getUTCFullYear() + n);
  else d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString();
}

/** Start of the current calendar month in IST, as an ISO string (used for monthly quotas). */
export function monthStartIst(at = clock.now()): string {
  const ist = new Date(at.getTime() + 5.5 * 3_600_000);
  const start = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 5.5 * 3_600_000;
  return new Date(start).toISOString();
}
