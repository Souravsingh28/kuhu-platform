import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { config } from "../config.ts";
import { migrate } from "./schema.ts";

export type Row = Record<string, any>;
export type Param = string | number | bigint | null | undefined | boolean;

let db: DatabaseSync | null = null;
const statements = new Map<string, StatementSync>();

export function openDb(file = config.dbFile): DatabaseSync {
  if (db) return db;
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
  migrate(db);
  return db;
}

export function getDb(): DatabaseSync {
  if (!db) return openDb();
  return db;
}

export function closeDb() {
  statements.clear();
  db?.close();
  db = null;
}

function stmt(sql: string): StatementSync {
  let s = statements.get(sql);
  if (!s) { s = getDb().prepare(sql); statements.set(sql, s); }
  return s;
}

const norm = (ps: Param[]) => ps.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p));

export const one = <T = Row>(sql: string, ...ps: Param[]) => stmt(sql).get(...norm(ps)) as T | undefined;
export const all = <T = Row>(sql: string, ...ps: Param[]) => stmt(sql).all(...norm(ps)) as T[];
export const run = (sql: string, ...ps: Param[]) => stmt(sql).run(...norm(ps));
export const scalar = <T = number>(sql: string, ...ps: Param[]): T => {
  const r = stmt(sql).get(...norm(ps)) as Row | undefined;
  return (r ? Object.values(r)[0] : null) as T;
};

let depth = 0;
/** Synchronous transaction with savepoint nesting. Never await inside the callback. */
export function tx<T>(fn: () => T): T {
  const d = getDb();
  if (depth === 0) d.exec("BEGIN IMMEDIATE"); else d.exec(`SAVEPOINT sp${depth}`);
  depth++;
  try {
    const result = fn();
    depth--;
    if (depth === 0) d.exec("COMMIT"); else d.exec(`RELEASE sp${depth}`);
    return result;
  } catch (e) {
    depth--;
    if (depth === 0) d.exec("ROLLBACK"); else d.exec(`ROLLBACK TO sp${depth}; RELEASE sp${depth}`);
    throw e;
  }
}

export function insert(table: string, row: Record<string, Param>) {
  const keys = Object.keys(row);
  return run(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...keys.map((k) => row[k]));
}

export function update(table: string, id: string, patch: Record<string, Param>, idCol = "id") {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  return run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE ${idCol} = ?`, ...keys.map((k) => patch[k]), id);
}

export function parseJson<T>(s: unknown, fallback: T): T {
  if (typeof s !== "string" || !s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

/** Next value of a named counter (invoice numbers, order numbers). Call inside tx(). */
export function nextCounter(name: string): number {
  run("INSERT INTO counters (name, value) VALUES (?, 0) ON CONFLICT(name) DO NOTHING", name);
  run("UPDATE counters SET value = value + 1 WHERE name = ?", name);
  return scalar<number>("SELECT value FROM counters WHERE name = ?", name);
}
