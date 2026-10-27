import { config } from "../config.ts";
import { all, one, parseJson, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";

/** Operational policy settings editable from Settings in the command center. */
export const SETTING_DEFAULTS = {
  past_due_grace_days: 3,
  dispute_policy: "suspend" as "suspend" | "keep",
  require_staff_mfa: config.staffMfaRequired,
  message_rate_per_10s: 6,
  auto_mute_after_blocks: 3,
  auto_mute_minutes: 15,
  directory_enabled: true,
  data_retention_days: 730,
  support_email: "care@kuhu.example",
  gst_number: "",
  legal_entity: "KUHU Private Society",
};
export type SettingKey = keyof typeof SETTING_DEFAULTS;

const cache = new Map<string, unknown>();

export function getSetting<K extends SettingKey>(key: K): (typeof SETTING_DEFAULTS)[K] {
  if (cache.has(key)) return cache.get(key) as (typeof SETTING_DEFAULTS)[K];
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = ?", key);
  const v = row ? parseJson(row.value, SETTING_DEFAULTS[key]) : SETTING_DEFAULTS[key];
  cache.set(key, v);
  return v as (typeof SETTING_DEFAULTS)[K];
}

export function setSetting<K extends SettingKey>(key: K, value: (typeof SETTING_DEFAULTS)[K], actorId: string | null) {
  run(
    "INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at",
    key, JSON.stringify(value), actorId, clock.iso(),
  );
  cache.set(key, value);
}

export function allSettings() {
  return Object.fromEntries((Object.keys(SETTING_DEFAULTS) as SettingKey[]).map((k) => [k, getSetting(k)])) as typeof SETTING_DEFAULTS;
}

/** Production always requires staff MFA, whatever is stored in settings. */
export const staffMfaRequired = () => config.staffMfaRequired || Boolean(getSetting("require_staff_mfa"));

export function featureFlag(key: string): boolean {
  return Boolean(one<{ enabled: number }>("SELECT enabled FROM feature_flags WHERE key = ?", key)?.enabled);
}

export function featureFlags() {
  return all<{ key: string; enabled: number; description: string }>("SELECT * FROM feature_flags ORDER BY key");
}

export function clearSettingsCache() { cache.clear(); }
