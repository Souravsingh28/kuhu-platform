import { all, one, parseJson, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { audit } from "./audit.ts";

/**
 * Website Builder store. Every section has a published value and an optional draft. Staff can
 * preview drafts on the live site (?preview=1) before publishing. Defaults mirror the original
 * KUHU landing page copy so nothing changes until an editor publishes.
 */
export const SITE_DEFAULTS = {
  announcement: { enabled: false, text: "Founding memberships are now open.", linkLabel: "Explore Membership", href: "/membership" },
  hero: {
    badge: "Welcome to KUHU",
    title: "WHERE\nCONNECTION,\nSTILLNESS, AND\nCREATIVE MOVEMENT\nMEET.",
    lead: "An intentional, shared sanctuary to practice mindfulness, exchange stories, and nourish every season of your life.",
    primaryLabel: "Explore Membership", primaryHref: "/membership",
    secondaryLabel: "Enter the community", secondaryHref: "/community",
  },
  home_sections: { circles: true, discover: true, plans: true, events: true, testimonials: true, journal: true },
  cta: {
    title: "Ready to refine your vision?",
    body: "Share what you are looking for and KUHU will hold your consultation request for a thoughtful next step.",
    label: "Request a consultation", href: "/consultations",
  },
  testimonials: [
    { quote: "KUHU feels like the quiet room at a party where the real conversations happen.", name: "Ananya", detail: "Privé member, Bengaluru" },
    { quote: "I came for the art classes and stayed for the people. It has changed the shape of my weeks.", name: "Rohan", detail: "Plus member, Mumbai" },
    { quote: "Thoughtfully hosted, never performative. Exactly what I was looking for.", name: "Meera", detail: "Circle member, Pune" },
  ],
  faq: [
    { q: "What is KUHU?", a: "KUHU is a curated, subscription-led private society for mindful connection — circles, salons, experiences and a members' journal, held with care." },
    { q: "How does membership work?", a: "Choose a tier, verify your email and complete a secure checkout. Your benefits activate as soon as the payment is confirmed by our payment partner." },
    { q: "Can I cancel any time?", a: "Yes. Cancel from My KUHU → Membership. You keep access through the date you've paid for, and you won't be charged again." },
    { q: "Which payment methods are supported?", a: "UPI, cards and netbanking through our payment partner. KUHU never stores your card details." },
    { q: "How is the community kept safe?", a: "Every space has house rules, trained moderators, reporting tools and a fair appeal process. Filters help, but people make the decisions." },
    { q: "Do you offer gift memberships?", a: "Yes — gift any tier from the Membership page. The recipient receives a personal code to redeem." },
  ],
  story: {
    title: "A society built slowly, on purpose.",
    lead: "KUHU began as a handful of conversations about how rare it has become to feel genuinely met.",
    body: "We wanted a place that felt like the best kind of evening: unhurried, warm, a little bit surprising.\n\n## What we believe\n\n- Connection deserves intention, not algorithms.\n- Stillness and creativity belong together.\n- Small, curated circles create real belonging.\n- Safety and trust are designed in, not bolted on.\n\n## How KUHU works\n\nMembers join a tier that fits their season of life. Each tier opens a different set of rooms, circles, salons and experiences — from slow coffee meet-ups to invitation-only lounges.\n\n> Belonging is not a feature. It is a practice.",
  },
  footer: {
    tagline: "Mindful community & well-being.\nA thoughtful space to connect and restore.",
    copyright: "Copyright © KUHU 2026 | Designed with intention.",
    note: "Private society",
  },
  seo: {
    title: "KUHU — Mindful Community & Well-Being",
    description: "KUHU is a private society for mindful connection: curated circles, salons, experiences and a members' journal.",
  },
};
export type SiteKey = keyof typeof SITE_DEFAULTS;
export const SITE_KEYS = Object.keys(SITE_DEFAULTS) as SiteKey[];

type Row = { key: string; published: string | null; draft: string | null; updated_at: string; published_at: string | null };

export function getSite<K extends SiteKey>(key: K, preview = false): (typeof SITE_DEFAULTS)[K] {
  const row = one<Row>("SELECT * FROM site_settings WHERE key = ?", key);
  const fallback = SITE_DEFAULTS[key];
  if (!row) return fallback;
  if (preview && row.draft) return parseJson(row.draft, fallback);
  return parseJson(row.published, fallback);
}

export function siteDraftState() {
  return Object.fromEntries(all<Row>("SELECT * FROM site_settings").map((r) => [r.key, { hasDraft: Boolean(r.draft), updatedAt: r.updated_at, publishedAt: r.published_at }]));
}

export function saveSiteDraft<K extends SiteKey>(key: K, value: (typeof SITE_DEFAULTS)[K], actorId: string) {
  run(
    `INSERT INTO site_settings (key, published, draft, updated_by, updated_at) VALUES (?, NULL, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET draft = excluded.draft, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    key, JSON.stringify(value), actorId, clock.iso(),
  );
  audit(actorId, "site.draft_saved", { type: "site", id: key });
}

export function publishSite(actorId: string, keys?: SiteKey[]) {
  const rows = all<Row>("SELECT * FROM site_settings WHERE draft IS NOT NULL");
  for (const r of rows) {
    if (keys && !keys.includes(r.key as SiteKey)) continue;
    run("UPDATE site_settings SET published = draft, draft = NULL, published_at = ? WHERE key = ?", clock.iso(), r.key);
    audit(actorId, "site.published", { type: "site", id: r.key }, { before: parseJson(r.published, null), after: parseJson(r.draft, null) });
  }
}

export function discardSiteDraft(key: SiteKey, actorId: string) {
  run("UPDATE site_settings SET draft = NULL WHERE key = ?", key);
  audit(actorId, "site.draft_discarded", { type: "site", id: key });
}

// ---- landing pages ----
export interface PageRow { id: string; slug: string; title: string; body: string; draft_body: string | null; status: "draft" | "published"; seo_title: string; seo_description: string; noindex: number; updated_at: string; published_at: string | null }
export const getPageBySlug = (slug: string) => one<PageRow>("SELECT * FROM pages WHERE slug = ?", slug);
export const getPage = (id: string) => one<PageRow>("SELECT * FROM pages WHERE id = ?", id);
export const listPages = () => all<PageRow>("SELECT * FROM pages ORDER BY updated_at DESC");

// ---- redirects ----
export const findRedirect = (path: string) => one<{ to_path: string; status_code: number }>("SELECT to_path, status_code FROM redirects WHERE from_path = ?", path);
