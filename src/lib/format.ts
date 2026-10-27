const moneyFmt = new Map<string, Intl.NumberFormat>();

/** Amounts are stored as integer minor units (paise). */
export function money(minor: number, currency = "INR"): string {
  const whole = minor % 100 === 0;
  const key = `${currency}:${whole}`;
  let f = moneyFmt.get(key);
  if (!f) {
    f = new Intl.NumberFormat("en-IN", { style: "currency", currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
    moneyFmt.set(key, f);
  }
  return f.format(minor / 100);
}

/** Parses "1,499" or "1499.50" (rupees) into paise. */
export function parseMoney(input: unknown): number {
  const n = Number(String(input ?? "").replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

const TZ = "Asia/Kolkata";
const dFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: TZ });
const dtFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: TZ });
const wdFmt = new Intl.DateTimeFormat("en-IN", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", timeZone: TZ });
const tFmt = new Intl.DateTimeFormat("en-IN", { hour: "numeric", minute: "2-digit", timeZone: TZ });

export const fmtDate = (iso?: string | null) => (iso ? dFmt.format(new Date(iso)) : "—");
export const fmtDateTime = (iso?: string | null) => (iso ? dtFmt.format(new Date(iso)) : "—");
export const fmtLongDateTime = (iso?: string | null) => (iso ? wdFmt.format(new Date(iso)) : "—");
export const fmtTime = (iso?: string | null) => (iso ? tFmt.format(new Date(iso)) : "");

/** Value for <input type="datetime-local"> in IST. */
export function toLocalInput(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(new Date(iso).getTime() + 5.5 * 3_600_000);
  return d.toISOString().slice(0, 16);
}

/** Parses a datetime-local value entered in IST into an ISO string. */
export function fromLocalInput(v: unknown): string | null {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) return null;
  const ms = Date.parse(`${s.slice(0, 16)}:00+05:30`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function slugify(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "item";
}

export function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s;
}

export function relative(iso: string, nowMs: number): string {
  const diff = Math.round((nowMs - new Date(iso).getTime()) / 1000);
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d ago`;
  return fmtDate(iso);
}

export const csvCell = (v: unknown) => {
  const s = String(v ?? "");
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; // neutralise spreadsheet formula injection
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
export const toCsv = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
