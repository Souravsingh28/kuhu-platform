import { all, insert, one, run } from "../db/index.ts";

/**
 * Platform roles authorise management actions. They are orthogonal to plan entitlements:
 * a moderator is not automatically a paid member, and a Signature member cannot moderate.
 */
export const CAPABILITIES = {
  "overview.read": "View command center overview and KPIs",
  "site.write": "Edit website builder drafts, landing pages and redirects",
  "site.publish": "Publish website changes",
  "plans.read": "View plans, entitlements and previews",
  "plans.write": "Create and change plans, entitlements and features",
  "coupons.write": "Manage coupons, invitations and gift codes",
  "grants.write": "Grant complimentary memberships and individual features",
  "members.read": "Search and view member records",
  "members.write": "Edit member profiles, notes and verification",
  "members.export": "Export member data",
  "members.erase": "Process erasure requests",
  "members.impersonate": "Preview the member experience as a plan (read-only)",
  "community.write": "Manage circles, rooms, announcements and join approvals",
  "chats.moderate": "Read and moderate any room",
  "moderation.review": "Work the review queue, reports and appeals",
  "sanctions.write": "Warn, mute, suspend and ban members",
  "keyword_rules.write": "Manage keyword filtering rules",
  "content.write": "Draft articles, newsletters and media",
  "content.publish": "Approve and publish content",
  "newsletter.send": "Send newsletters and campaigns",
  "events.write": "Create and manage events and sessions",
  "events.checkin": "Check in attendees",
  "commerce.write": "Manage all products, inventory and orders",
  "partner.own": "Manage own products, bookings and fulfilment only",
  "orders.fulfill": "Fulfil and ship orders",
  "refunds.request": "Request refunds",
  "refunds.approve": "Approve and execute refunds",
  "finance.read": "View payments, invoices, ledger and finance exports",
  "support.read": "View support tickets and limited account metadata",
  "support.write": "Reply to and resolve support tickets",
  "engagement.send": "Send in-app notifications and broadcasts",
  "staff.manage": "Manage staff accounts, roles and the capability matrix",
  "settings.write": "Change platform, security and payment settings",
  "audit.read": "Read the audit trail",
  "accounting.read": "View books: journal, P&L, GST and cash reports",
  "accounting.write": "Post journal entries and manage the chart of accounts",
  "expenses.submit": "Submit expenses and receipts",
  "expenses.approve": "Approve and pay expenses",
  "hr.read": "View the staff directory and HR records",
  "hr.write": "Manage employees, departments and onboarding",
  "leave.approve": "Approve or reject leave requests",
  "payroll.run": "Prepare, approve and pay payroll",
  "media.write": "Upload and manage media in the gallery",
} as const;

export type Capability = keyof typeof CAPABILITIES;
export const ALL_CAPS = Object.keys(CAPABILITIES) as Capability[];

/** Capabilities that always require an MFA-verified staff session. */
export const SENSITIVE_CAPS = new Set<Capability>([
  "refunds.approve", "staff.manage", "settings.write", "members.erase", "members.export", "plans.write", "grants.write", "payroll.run", "accounting.write",
]);

export const ROLE_DEFAULTS: { key: string; label: string; description: string; caps: Capability[] }[] = [
  { key: "super_admin", label: "Super Admin", description: "All configuration, emergency actions and owner-only controls.", caps: ALL_CAPS },
  {
    key: "admin", label: "Admin", description: "Approved management permissions; finance and content scope delegated.",
    caps: ALL_CAPS.filter((c) => !["staff.manage", "settings.write", "members.erase"].includes(c)),
  },
  {
    key: "content_editor", label: "Content Editor", description: "Draft and publish approved content and media.",
    caps: ["overview.read", "site.write", "content.write", "content.publish", "newsletter.send", "media.write", "expenses.submit"],
  },
  {
    key: "community_manager", label: "Community Manager", description: "Groups, rooms, events and member operations.",
    caps: ["overview.read", "members.read", "members.write", "community.write", "chats.moderate", "moderation.review", "events.write", "events.checkin", "engagement.send", "support.read", "media.write", "expenses.submit"],
  },
  {
    key: "moderator", label: "Moderator", description: "Review reports, remove content, mute and suspend within scope.",
    caps: ["members.read", "chats.moderate", "moderation.review", "sanctions.write", "keyword_rules.write"],
  },
  {
    key: "support_agent", label: "Support Agent", description: "Tickets and limited account metadata.",
    caps: ["support.read", "support.write", "members.read", "refunds.request"],
  },
  {
    key: "vendor", label: "Vendor / Partner", description: "Own products, bookings and fulfilment only.",
    caps: ["partner.own", "media.write"],
  },
  {
    key: "accountant", label: "Accountant", description: "Books, GST, expenses, refunds approval and finance exports.",
    caps: ["overview.read", "finance.read", "refunds.request", "refunds.approve", "accounting.read", "accounting.write", "expenses.submit", "expenses.approve", "audit.read"],
  },
  {
    key: "hr_manager", label: "HR Manager", description: "People, departments, leave and payroll.",
    caps: ["overview.read", "hr.read", "hr.write", "leave.approve", "payroll.run", "expenses.submit", "media.write"],
  },
];

const cache = new Map<string, { roles: string[]; caps: Set<string> }>();

export function staffAccess(userId: string): { roles: string[]; caps: Set<string> } {
  let hit = cache.get(userId);
  if (!hit) {
    const roles = all<{ role_key: string }>("SELECT role_key FROM user_roles WHERE user_id = ?", userId).map((r) => r.role_key);
    const caps = new Set(all<{ capability: string }>(
      "SELECT DISTINCT rp.capability FROM role_permissions rp JOIN user_roles ur ON ur.role_key = rp.role_key WHERE ur.user_id = ?", userId,
    ).map((r) => r.capability));
    hit = { roles, caps };
    cache.set(userId, hit);
  }
  return hit;
}

export function invalidateStaffAccess(userId?: string) {
  if (userId) cache.delete(userId); else cache.clear();
}

/**
 * Keeps system roles in step with the code: creates missing roles and grants capabilities that
 * did not exist at the last sync. Capabilities an admin removed from a role stay removed.
 */
export function syncRoles() {
  const known = new Set<string>(JSON.parse(one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'known_capabilities'")?.value ?? "[]"));
  const firstSync = known.size === 0;
  for (const r of ROLE_DEFAULTS) {
    if (!one("SELECT 1 FROM staff_roles WHERE key = ?", r.key)) {
      insert("staff_roles", { key: r.key, label: r.label, description: r.description, system: 1 });
      for (const c of r.caps) run("INSERT OR IGNORE INTO role_permissions (role_key, capability) VALUES (?, ?)", r.key, c);
      continue;
    }
    for (const c of r.caps) if (!firstSync && !known.has(c)) run("INSERT OR IGNORE INTO role_permissions (role_key, capability) VALUES (?, ?)", r.key, c);
  }
  for (const c of ALL_CAPS) run("INSERT OR IGNORE INTO role_permissions (role_key, capability) VALUES ('super_admin', ?)", c);
  run("INSERT INTO app_settings (key, value, updated_at) VALUES ('known_capabilities', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(ALL_CAPS), new Date().toISOString());
  invalidateStaffAccess();
}
