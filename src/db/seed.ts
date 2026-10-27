import { config } from "../config.ts";
import { addDays, clock } from "../lib/clock.ts";
import { newId, randomToken } from "../lib/security.ts";
import { ROLE_DEFAULTS } from "../domain/permissions.ts";
import { createUser } from "../domain/users.ts";
import { ensureAccounts } from "../domain/accounting.ts";
import { insert, one, openDb, run, tx } from "./index.ts";

const now = () => clock.iso();
const atIst = (daysFromNow: number, hhmm: string) => {
  const d = new Date(clock.ms() + daysFromNow * 86_400_000 + 5.5 * 3_600_000);
  const [h, m] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m) - 5.5 * 3_600_000).toISOString();
};

export const DEMO_PASSWORD = "kuhu-member-2026";

const FEATURES = [
  ["feed", "Community feed", "Conversations, announcements and member posts.", "module", "/feed"],
  ["chat", "Member chat rooms", "Real-time rooms hosted around shared interests.", "module", "/rooms"],
  ["circles", "KUHU Circles", "Small curated groups around art, travel, wellness and more.", "module", "/circles"],
  ["events", "Events & bookings", "Reserve gatherings, classes and experiences. Limit = bookings per month.", "quantity", "/calendar"],
  ["journal", "Members' journal", "Long-form writing, practices and the living library.", "module", "/library"],
  ["marketplace", "Marketplace", "Members-only objects, experiences and partner offers.", "module", "/marketplace"],
  ["directory", "Member directory", "Opt-in directory of fellow members.", "module", "/directory"],
  ["concierge", "KUHU Concierge", "Human-led help with experiences, reservations and expert sessions.", "module", "/concierge"],
  ["salons", "Private salons", "Invitation-only live sessions and expert AMAs.", "module", "/calendar?kind=salon"],
  ["lounges", "Exclusive lounges", "The most private rooms in KUHU.", "module", "/lounges"],
  ["passport", "Member Passport", "Your private timeline of attended events and milestones.", "module", "/passport"],
] as const;

type Ent = [string, "full" | "preview", number | null];
const PLANS: { slug: string; label: string; short: string; long: string; monthly: number; annual: number; rank: number; badge: string; featured: number; visibility: "public" | "invite"; trial: number; benefits: string[]; ents: Ent[] }[] = [
  {
    slug: "circle", label: "Circle", short: "A gentle way into KUHU.", long: "Join the community feed, curated circles and two gatherings a month.",
    monthly: 99_900, annual: 999_000, rank: 1, badge: "", featured: 0, visibility: "public", trial: 7,
    benefits: ["Community feed & KUHU Circles", "2 event bookings each month", "Preview of the members' journal", "Marketplace preview"],
    ents: [["feed", "full", null], ["circles", "full", null], ["events", "full", 2], ["journal", "preview", null], ["marketplace", "preview", null], ["passport", "full", null]],
  },
  {
    slug: "plus", label: "Plus", short: "The full KUHU rhythm.", long: "Member chat, the full journal and marketplace, the directory and five bookings a month.",
    monthly: 249_900, annual: 2_499_000, rank: 2, badge: "Most loved", featured: 1, visibility: "public", trial: 0,
    benefits: ["Everything in Circle", "Member chat rooms", "5 event bookings each month", "Full members' journal & marketplace", "Member directory"],
    ents: [["feed", "full", null], ["chat", "full", null], ["circles", "full", null], ["events", "full", 5], ["journal", "full", null], ["marketplace", "full", null], ["directory", "full", null], ["passport", "full", null]],
  },
  {
    slug: "prive", label: "Privé", short: "Salons, concierge and closer circles.", long: "Private salons, KUHU Concierge, the Privé Salon room and ten bookings a month.",
    monthly: 599_900, annual: 5_999_000, rank: 3, badge: "", featured: 0, visibility: "public", trial: 0,
    benefits: ["Everything in Plus", "KUHU Concierge", "Private salons & expert AMAs", "10 event bookings each month", "Privé Salon room"],
    ents: [["feed", "full", null], ["chat", "full", null], ["circles", "full", null], ["events", "full", 10], ["journal", "full", null], ["marketplace", "full", null], ["directory", "full", null], ["concierge", "full", null], ["salons", "full", null], ["passport", "full", null]],
  },
  {
    slug: "signature", label: "Signature", short: "KUHU, entirely.", long: "Unlimited bookings, exclusive lounges, retreats and personal concierge.",
    monthly: 1_499_900, annual: 14_999_000, rank: 4, badge: "Signature", featured: 0, visibility: "public", trial: 0,
    benefits: ["Everything in Privé", "Exclusive lounges", "Unlimited event bookings", "Priority retreats", "Personal concierge"],
    ents: [["feed", "full", null], ["chat", "full", null], ["circles", "full", null], ["events", "full", null], ["journal", "full", null], ["marketplace", "full", null], ["directory", "full", null], ["concierge", "full", null], ["salons", "full", null], ["lounges", "full", null], ["passport", "full", null]],
  },
  {
    slug: "founding", label: "Founding Member", short: "By invitation, for our first members.", long: "Plus benefits at a founding price, for life.",
    monthly: 199_900, annual: 1_999_000, rank: 2, badge: "Invitation only", featured: 0, visibility: "invite", trial: 0,
    benefits: ["All Plus benefits", "Founding price held for life", "Founders' Table room"],
    ents: [["feed", "full", null], ["chat", "full", null], ["circles", "full", null], ["events", "full", 5], ["journal", "full", null], ["marketplace", "full", null], ["directory", "full", null], ["passport", "full", null]],
  },
];

const ARTICLES = [
  { slug: "small-rest-is-still-rest", title: "Small rest is still rest", category: "Journal", symbol: "○", visibility: "public", body: "Rest does not have to arrive as a full day off. A quiet cup of tea, a walk without an errand attached, or ten minutes with your phone in another room can still interrupt the habit of constant output.\n\nThe practice is not to perfect rest, but to notice when your body is asking for less.\n\n## Three small rests\n\n- A slow breakfast, eaten sitting down.\n- A walk with no destination.\n- Ten minutes of nothing, on purpose.\n\n> Rest is not a reward for finishing. It is part of how we keep going." },
  { slug: "living-inside-a-season-of-change", title: "Living inside a season of change", category: "Journal", symbol: "◇", visibility: "members", body: "Transitions can be disorienting because the old shape of life is no longer reliable while the new shape has not fully formed.\n\nNaming the in-between can make it easier to move through it without rushing to create certainty.\n\n## A practice for the in-between\n\n1. Write down what has ended.\n2. Write down what has not yet begun.\n3. Notice what is steady, even now." },
  { slug: "a-softer-language-for-boundaries", title: "A softer language for boundaries", category: "Journal", symbol: "△", visibility: "public", body: "A boundary can be clear without being cold. Simple phrases such as *'I don't have capacity for that today'* or *'I can help with this part, not the whole thing'* can protect energy while preserving connection." },
  { slug: "seven-minute-grounding", title: "Seven-minute grounding", category: "Practice", symbol: "△", visibility: "members", body: "A short guided reset for busy or emotionally full days.\n\n1. Sit, and feel the weight of your body.\n2. Name five things you can see.\n3. Breathe out for longer than you breathe in, seven times.\n4. Return slowly." },
  { slug: "a-small-reading-list-for-change", title: "A small reading list for change", category: "Living Library", symbol: "◇", visibility: "public", body: "Essays and excerpts selected around identity, transition and rest.\n\n- On slowness and attention\n- Letters about beginning again\n- Notes on friendship in adulthood" },
  { slug: "the-art-of-real-rest", title: "The art of real rest", category: "Audio", symbol: "○", visibility: "members", body: "A conversation about stopping before exhaustion becomes the only signal.\n\nListen in the members' library, with notes and prompts to carry into your week." },
  { slug: "journal-prompts-for-in-between-seasons", title: "Journal prompts for in-between seasons", category: "Practice", symbol: "△", visibility: "public", body: "Five gentle prompts when your next chapter is not fully clear yet.\n\n1. What am I ready to put down?\n2. What do I want more of, even in small doses?\n3. Who helps me feel like myself?\n4. What would 'enough' look like this month?\n5. What am I curious about right now?" },
  { slug: "boundaries-without-hard-edges", title: "Boundaries without hard edges", category: "Audio", symbol: "○", visibility: "plans", body: "A practical conversation on care, communication and capacity — recorded at a Privé salon." },
  { slug: "small-rituals-steady-days", title: "Small rituals, steady days", category: "Living Library", symbol: "◇", visibility: "members", body: "A collection of simple practices for creating anchors in everyday life: the first cup of tea, the evening walk, the Sunday reset." },
];

export function seedIfEmpty(): { adminPassword: string; demoPassword: string } | null {
  openDb();
  if (one("SELECT 1 FROM staff_roles LIMIT 1")) return null;
  const adminPassword = config.seedAdminPassword || (config.isProd ? randomToken(12) : "kuhu-admin-2026");
  const demoPassword = config.seedDemoPassword || (config.isProd ? randomToken(9) : DEMO_PASSWORD);
  tx(() => seed(adminPassword, demoPassword));
  return { adminPassword, demoPassword };
}

function seed(adminPassword: string, demoPassword: string) {
  // roles & capability matrix
  for (const r of ROLE_DEFAULTS) {
    insert("staff_roles", { key: r.key, label: r.label, description: r.description, system: 1 });
    for (const c of r.caps) insert("role_permissions", { role_key: r.key, capability: c });
  }
  // features
  FEATURES.forEach(([key, label, description, kind, path], i) => insert("features", { key, label, description, kind, member_path: path, sort_order: i }));
  // plans
  const planIds: Record<string, string> = {};
  PLANS.forEach((p, i) => {
    const id = newId("pln");
    planIds[p.slug] = id;
    insert("plans", {
      id, slug: p.slug, label: p.label, short_copy: p.short, long_copy: p.long, monthly_price: p.monthly, annual_price: p.annual,
      currency: "INR", tax_behavior: "inclusive", tax_rate_bps: 1800, benefits: JSON.stringify(p.benefits), badge: p.badge,
      featured: p.featured, visibility: p.visibility, status: "published", trial_days: p.trial, rank: p.rank, sort_order: i,
      current_version: 1, created_at: now(), updated_at: now(),
    });
    for (const [feature, mode, limit] of p.ents) insert("plan_entitlements", { plan_id: id, feature_key: feature, mode, limit_value: limit });
    insert("plan_versions", { id: newId("plv"), plan_id: id, version: 1, snapshot: JSON.stringify({ seeded: true, entitlements: p.ents }), note: "Initial publication", effective_at: now(), created_at: now() });
  });

  // staff
  const mkStaff = (email: string, name: string, role: string, password = demoPassword) => {
    const u = createUser({ email, password, displayName: name, verified: true, source: "seed" });
    run("UPDATE user_profiles SET onboarded_at = ?, rules_accepted_at = ?, verified_badge = 1 WHERE user_id = ?", now(), now(), u.id);
    insert("user_roles", { user_id: u.id, role_key: role, created_at: now() });
    return u.id;
  };
  const adminId = mkStaff("admin@kuhu.local", "KUHU Admin", "super_admin", adminPassword);
  const editorId = mkStaff("editor@kuhu.local", "Ira (Editor)", "content_editor");
  mkStaff("community@kuhu.local", "Kabir (Community)", "community_manager");
  mkStaff("moderator@kuhu.local", "Noor (Moderator)", "moderator");
  mkStaff("support@kuhu.local", "Sana (Care)", "support_agent");
  const partnerId = mkStaff("partner@kuhu.local", "Clay & Kiln Studio", "vendor");
  const accountantId = mkStaff("accounts@kuhu.local", "Meher (Accounts)", "accountant");
  const peopleId = mkStaff("people@kuhu.local", "Arjun (People)", "hr_manager");
  seedPeople({ adminId, editorId, accountantId, peopleId });

  // demo members, one per tier
  const members: Record<string, string> = {};
  const mkMember = (email: string, name: string, plan: string | null, city: string, interests: string[]) => {
    const u = createUser({ email, password: demoPassword, displayName: name, verified: true, source: "seed" });
    run("UPDATE user_profiles SET onboarded_at = ?, rules_accepted_at = ?, city = ?, interests = ?, directory_opt_in = 1, show_city = 1, bio = ? WHERE user_id = ?",
      now(), now(), city, JSON.stringify(interests), `${name.split(" ")[0]} loves ${interests.join(", ").toLowerCase()}.`, u.id);
    if (plan) {
      const sid = newId("sub");
      insert("subscriptions", { id: sid, user_id: u.id, plan_id: planIds[plan], plan_version: 1, status: "active", interval: "year", source: "grant", current_period_start: now(), current_period_end: addDays(now(), 365), note: "Demo membership", created_at: now(), updated_at: now() });
      insert("subscription_events", { id: newId("sev"), subscription_id: sid, type: "activated", data: JSON.stringify({ source: "grant", note: "Seed demo" }), created_at: now() });
    }
    members[email] = u.id;
    return u.id;
  };
  mkMember("circle@kuhu.local", "Aarav Mehta", "circle", "Pune", ["Wellness", "Literature"]);
  mkMember("plus@kuhu.local", "Diya Rao", "plus", "Mumbai", ["Art", "Music"]);
  mkMember("prive@kuhu.local", "Kavya Iyer", "prive", "Bengaluru", ["Travel", "Food & slow living"]);
  mkMember("signature@kuhu.local", "Vikram Shah", "signature", "Delhi", ["Entrepreneurship", "Art"]);
  mkMember("guest@kuhu.local", "Riya Kapoor", null, "Hyderabad", ["Mindfulness"]);

  // rooms
  const room = (slug: string, name: string, description: string, symbol: string, opts: Partial<Record<string, string | number>> = {}, plans: string[] = []) => {
    const id = newId("room");
    insert("rooms", {
      id, slug, name, description, symbol, topics: JSON.stringify(opts.topics ? String(opts.topics).split(",") : []), rules: String(opts.rules ?? "Be kind, be curious, keep confidences."),
      access_mode: String(opts.access_mode ?? "members"), lounge: Number(opts.lounge ?? 0), announcement_only: Number(opts.announcement_only ?? 0),
      slow_mode_seconds: Number(opts.slow ?? 0), capacity: opts.capacity === undefined ? null : Number(opts.capacity), join_approval: Number(opts.join_approval ?? 0),
      sort_order: Number(opts.sort ?? 0), created_by: adminId, created_at: now(), updated_at: now(),
    });
    for (const p of plans) insert("room_plan_access", { room_id: id, plan_id: planIds[p] });
    return id;
  };
  const welcome = room("welcome-lounge", "The Welcome Lounge", "Say hello, share what brought you to KUHU, and find your people.", "○", { topics: "introductions,hello", sort: 1 });
  room("announcements", "KUHU Announcements", "News from the KUHU team. Read-only for members.", "✧", { announcement_only: 1, sort: 0 });
  room("slow-living", "Slow Living", "Rituals, recipes and the art of an unhurried week.", "◇", { topics: "rituals,food,home", sort: 2, slow: 10 });
  const art = room("art-studio", "Art Studio", "Works in progress, inspiration and studio talk.", "△", { access_mode: "restricted", topics: "art,making", sort: 3 }, ["plus", "prive", "signature", "founding"]);
  room("prive-salon", "Privé Salon", "Conversation after the salons — for Privé and Signature members.", "☾", { access_mode: "restricted", sort: 4 }, ["prive", "signature"]);
  room("signature-lounge", "Signature Lounge", "The most private room in KUHU.", "✦", { access_mode: "restricted", lounge: 1, sort: 5 }, ["signature"]);
  room("founders-table", "Founders' Table", "For founding members, by invitation.", "❦", { access_mode: "invite", sort: 6 });

  for (const email of ["plus@kuhu.local", "prive@kuhu.local", "signature@kuhu.local"]) {
    insert("room_members", { room_id: welcome, user_id: members[email], role: "member", status: "active", last_read_at: now(), created_at: now() });
  }
  insert("room_members", { room_id: art, user_id: members["plus@kuhu.local"], role: "member", status: "active", last_read_at: now(), created_at: now() });
  const msgs: [string, string][] = [
    ["plus@kuhu.local", "Hello everyone — Diya from Mumbai. Mostly here for the art evenings ✧"],
    ["prive@kuhu.local", "Welcome Diya! The Sunday studio sessions are lovely. Bring an apron."],
    ["signature@kuhu.local", "Morning all. Anyone joining the slow walk this weekend?"],
  ];
  msgs.forEach(([email, body], i) => insert("messages", { id: newId("msg"), room_id: welcome, user_id: members[email], body, status: "visible", created_at: new Date(clock.ms() - (msgs.length - i) * 600_000).toISOString() }));

  // circles
  const circles: [string, string, string, string, "open" | "approval", string][] = [
    ["art", "Art & Making", "Tactile, non-judgmental making — clay, ink, collage.", "△", "open", "Art"],
    ["travel", "Slow Travel", "Unhurried journeys, local guides and travel notes.", "○", "open", "Travel"],
    ["wellness", "Wellness & Movement", "Breath, yoga, somatic practice and rest.", "◇", "open", "Wellness"],
    ["founders", "Builders & Founders", "Entrepreneurs sharing the quiet side of building.", "✧", "approval", "Entrepreneurship"],
    ["literature", "Reading Room", "A monthly book, a long conversation.", "☾", "open", "Literature"],
    ["bengaluru", "Bengaluru Chapter", "Local experiences and meet-ups in Bengaluru.", "❦", "approval", "Local experiences"],
  ];
  for (const [slug, name, description, symbol, join_policy, topic] of circles) {
    const id = newId("cir");
    insert("circles", { id, slug, name, description, symbol, join_policy, topic, city: slug === "bengaluru" ? "Bengaluru" : "", house_rules: "Listen generously. Share what is yours to share. What is said here stays here.", status: "active", created_by: adminId, created_at: now(), updated_at: now() });
    if (slug === "art") insert("circle_members", { circle_id: id, user_id: members["plus@kuhu.local"], role: "host", status: "active", created_at: now() });
  }
  insert("posts", { id: newId("pst"), circle_id: null, author_id: adminId, kind: "announcement", body: "Welcome to the KUHU community feed. Introduce yourself, share what you're reading, and look out for this month's salons.", status: "visible", pinned: 1, created_at: now(), updated_at: now() });
  insert("posts", { id: newId("pst"), circle_id: null, author_id: members["prive@kuhu.local"], kind: "post", body: "Finished 'Four Thousand Weeks' on the train today. Would love a reading circle on it — anyone?", status: "visible", pinned: 0, created_at: now(), updated_at: now() });

  // keyword rules
  const rule = (label: string, pattern: string, match_type: string, severity: string, action: string) =>
    insert("keyword_rules", { id: newId("kwr"), label, pattern, match_type, severity, action, active: 1, hits: 0, created_by: adminId, created_at: now(), updated_at: now() });
  rule("Spam: follower selling", "buy followers|free followers|crypto giveaway|guaranteed returns", "phrase", "medium", "block");
  rule("Shortened links (review)", "\\b(?:bit\\.ly|tinyurl\\.com|t\\.co)/\\S+", "regex", "medium", "review");
  rule("Insults", "idiot|stupid|loser|moron", "normalized", "low", "mask");
  rule("Severe abuse", "kill yourself|kys", "phrase", "high", "mute");
  rule("Phone numbers (privacy)", "(?<!\\d)(?:\\+91[\\s-]?)?[6-9]\\d{9}(?!\\d)", "regex", "low", "warn");
  rule("Allow: place names", "Scunthorpe|Middlesex", "exact", "low", "allow");

  // articles
  ARTICLES.forEach((a, i) => {
    const id = newId("art");
    const published = new Date(clock.ms() - (ARTICLES.length - i) * 3 * 86_400_000).toISOString();
    insert("articles", { id, slug: a.slug, title: a.title, excerpt: a.body.split("\n")[0].replace(/[*#>]/g, "").slice(0, 180), body: a.body, symbol: a.symbol, category: a.category, author_id: editorId, author_name: "KUHU Editorial", status: "published", visibility: a.visibility, published_at: published, created_at: published, updated_at: published });
    if (a.visibility === "plans") for (const p of ["prive", "signature"]) insert("article_plan_access", { article_id: id, plan_id: planIds[p] });
    insert("content_revisions", { id: newId("rev"), article_id: id, title: a.title, excerpt: "", body: a.body, editor_id: editorId, note: "Imported from original KUHU site", created_at: published });
  });
  insert("articles", { id: newId("art"), slug: "notes-from-the-first-salon", title: "Notes from the first salon", category: "Salon notes", symbol: "☾", excerpt: "What forty people learned about listening in one evening.", body: "Draft — to be completed after the salon.", author_id: editorId, author_name: "KUHU Editorial", status: "draft", visibility: "members", created_at: now(), updated_at: now() });

  // events (from the original community page, now real and bookable)
  const ev = (slug: string, title: string, summary: string, kind: string, days: number, time: string, hours: number, location: string, capacity: number | null, symbol: string, plans: string[] = [], extra: Record<string, string | number> = {}) => {
    const id = newId("evt");
    const starts = atIst(days, time);
    insert("events", {
      id, slug, title, summary, description: `${summary}\n\nArrive a few minutes early. Everything you need is provided; bring yourself exactly as you are.`,
      kind, mode: String(extra.mode ?? "in_person"), location, online_url: String(extra.online_url ?? ""), host_name: String(extra.host ?? "KUHU Hosts"), city: String(extra.city ?? "Bengaluru"),
      starts_at: starts, ends_at: new Date(Date.parse(starts) + hours * 3_600_000).toISOString(), capacity, price: Number(extra.price ?? 0),
      guest_allowance: Number(extra.guests ?? 0), cancel_cutoff_hours: 24, public_teaser: Number(extra.teaser ?? 1), symbol, status: "published", created_by: adminId, created_at: now(), updated_at: now(),
    });
    for (const p of plans) insert("event_plan_access", { event_id: id, plan_id: planIds[p] });
  };
  ev("mindful-meet-up", "Mindful Meet-up", "A gentle, hosted gathering for conversation, reflective prompts and unhurried connection.", "event", 3, "10:30", 2, "Community Circle, Indiranagar", 20, "○", [], { guests: 1 });
  ev("group-art-class", "Group Art Class", "A non-judgmental tactile art session with plenty of space to make, pause and share.", "class", 4, "16:00", 2, "Creative Studio, Indiranagar", 12, "◇", [], { price: 50_000 });
  ev("yoga-and-flow", "Yoga & Flow", "Restorative movement, breath-led stretching and grounded somatic practice.", "class", 6, "07:00", 1, "Wellness Room", 15, "△");
  ev("story-circle", "Story Circle", "A confidential listening circle built around lived stories and transitions.", "circle", 8, "18:30", 2, "Library Room", 2, "◇");
  ev("slow-walk-club", "Slow Walk Club", "An easy-paced community walk with mindful observation prompts and a shared tea pause.", "event", 10, "07:30", 2, "Cubbon Park, main gate", 30, "○", [], { guests: 2 });
  ev("quiet-hour-online", "Quiet Hour (online)", "A low-stimulation hour for journaling, breath, silence or reading.", "event", 2, "17:00", 1, "Online", null, "△", [], { mode: "online", online_url: "https://meet.example.com/kuhu-quiet-hour" });
  ev("salon-on-listening", "Privé Salon: The Art of Listening", "An intimate evening with a guest psychotherapist, followed by an open AMA.", "salon", 12, "19:30", 2, "A private home, Koramangala", 16, "☾", ["prive", "signature"], { teaser: 1, host: "Dr. A. Menon" });
  ev("coorg-retreat", "Signature Retreat: Coorg", "Three days of forest walks, slow food and stillness.", "retreat", 30, "09:00", 56, "Coorg, Karnataka", 10, "✦", ["signature"], { teaser: 1, price: 4_500_000, guests: 1 });

  // commerce
  const product = (slug: string, name: string, description: string, type: string, category: string, symbol: string, variants: [string, number, number | null][], extra: Record<string, string | number | null> = {}) => {
    const id = newId("prd");
    insert("products", { id, slug, name, description, type, category, symbol, members_only: Number(extra.members_only ?? 0), status: "active", partner_id: (extra.partner_id as string) ?? null, tax_rate_bps: Number(extra.tax ?? 1800), shipping_fee: type === "physical" ? 9_900 : 0, created_at: now(), updated_at: now() });
    variants.forEach(([name, price, stock], i) => {
      const vid = newId("var");
      insert("product_variants", { id: vid, product_id: id, sku: `${slug.toUpperCase().slice(0, 10)}-${i + 1}`, name, price, stock, active: 1, created_at: now() });
      if (stock !== null) insert("inventory_movements", { id: newId("inm"), variant_id: vid, delta: stock, reason: "restock", ref: "seed", created_at: now() });
    });
  };
  product("kuhu-field-journal", "KUHU Field Journal", "A cloth-bound journal with prompts for slow days. 160 pages, lay-flat binding.", "physical", "Objects", "◇", [["Navy", 120_000, 25], ["Blush", 120_000, 10]]);
  product("stillness-candle", "Stillness Candle", "Hand-poured soy candle with vetiver and cedar. 40 hours.", "physical", "Objects", "○", [["Standard", 180_000, 3]]);
  product("grounding-audio-series", "Seven-day Grounding (audio)", "Seven short guided practices to download and keep.", "digital", "Practices", "△", [["Standard", 49_900, null]]);
  product("private-pottery-session", "Private Pottery Session", "Two hours at the wheel with a master potter, for you and a friend.", "experience", "Experiences", "△", [["Standard", 450_000, 6]], { members_only: 1, partner_id: partnerId });
  product("slow-living-box", "The Slow Living Box", "A seasonal box of teas, a candle and a hand-written note.", "bundle", "Objects", "❦", [["Standard", 320_000, 10]], { members_only: 1 });
  product("hand-thrown-tea-cups", "Hand-thrown Tea Cups (pair)", "From our partner studio Clay & Kiln. Each pair is unique.", "physical", "Partner studio", "○", [["Ash glaze", 260_000, 8], ["Moss glaze", 260_000, 5]], { partner_id: partnerId });

  // offers, invitations, flags, landing page
  insert("coupons", { id: newId("cpn"), code: "WELCOME10", description: "10% off your first period", percent_off: 10, plan_ids: "[]", max_redemptions: 500, redemptions: 0, active: 1, created_at: now() });
  insert("coupons", { id: newId("cpn"), code: "FOUNDERSFREE", description: "Complimentary first month for founding members", percent_off: 100, plan_ids: JSON.stringify([planIds.founding]), max_redemptions: 10, redemptions: 0, active: 1, created_at: now() });
  insert("invitations", { id: newId("inv"), code: "FOUNDERS-2026", kind: "invite", plan_id: planIds.founding, message: "You're invited to become a KUHU founding member.", max_uses: 50, uses: 0, created_by: adminId, expires_at: addDays(now(), 120), created_at: now() });
  for (const [key, desc] of [["member_match", "Consent-based introductions by shared interests (Phase 5)"], ["ai_recommendations", "AI-assisted reading recommendations with opt-in (Phase 5)"], ["live_salons", "Live audio/video salons (Phase 5)"]]) {
    insert("feature_flags", { key, enabled: 0, description: desc, updated_at: now() });
  }
  insert("pages", { id: newId("page"), slug: "founding-members", title: "Become a founding member", body: "KUHU is opening its doors to a small group of founding members.\n\n## What founding members receive\n\n- Plus benefits at a founding price, held for life\n- A seat at the Founders' Table\n- A say in how KUHU grows\n\n[Request an invitation](/contact)", status: "published", seo_title: "Founding members — KUHU", seo_description: "Join KUHU as a founding member.", updated_by: adminId, created_at: now(), updated_at: now(), published_at: now() });
  insert("newsletter_subscribers", { id: newId("nsl"), email: "reader@example.com", interests: "[]", source: "seed", token: randomToken(16), consent_at: now(), created_at: now() });
}

function seedPeople(ids: { adminId: string; editorId: string; accountantId: string; peopleId: string }) {
  ensureAccounts();
  const dept = (name: string) => { const id = newId("dep"); insert("departments", { id, name, created_at: now() }); return id; };
  const d = { leadership: dept("Leadership"), community: dept("Community"), editorial: dept("Editorial"), ops: dept("Operations & Concierge"), finance: dept("Finance"), people: dept("People") };
  let n = 0;
  const emp = (name: string, email: string, title: string, dep: string, ctc: number, joinedDaysAgo: number, userId: string | null = null, status = "active") => {
    const id = newId("emp");
    insert("employees", { id, code: `EMP-${String(++n).padStart(4, "0")}`, user_id: userId, full_name: name, email, title, department_id: dep, employment_type: "full_time", status, joined_on: addDays(now(), -joinedDaysAgo).slice(0, 10), monthly_ctc: ctc, leave_balance: 18, created_at: now(), updated_at: now() });
    return id;
  };
  const founder = emp("Kuhu Founder", "admin@kuhu.local", "Founder & Director", d.leadership, 25_000_000, 420, ids.adminId);
  emp("Ira Sen", "editor@kuhu.local", "Managing Editor", d.editorial, 9_500_000, 300, ids.editorId);
  emp("Meher Bhatia", "accounts@kuhu.local", "Finance Lead", d.finance, 11_000_000, 260, ids.accountantId);
  emp("Arjun Nair", "people@kuhu.local", "People & Culture Lead", d.people, 10_500_000, 240, ids.peopleId);
  const host = emp("Tara Pillai", "tara@kuhu.example", "Community Host", d.community, 6_000_000, 180);
  emp("Dev Malhotra", "dev@kuhu.example", "Member Concierge", d.ops, 7_000_000, 90);
  emp("Zoya Khan", "zoya@kuhu.example", "Events Producer", d.ops, 7_500_000, 30, null, "onboarding");
  run("UPDATE departments SET head_employee_id = ? WHERE id = ?", founder, d.leadership);
  insert("leave_requests", { id: newId("lv"), employee_id: host, type: "annual", start_date: addDays(now(), 7).slice(0, 10), end_date: addDays(now(), 9).slice(0, 10), days: 3, reason: "Family wedding", status: "requested", created_at: now(), updated_at: now() });
  const vendor = newId("vnd");
  insert("vendors", { id: vendor, name: "Indiranagar Studio Rentals", gstin: "29ABCDE1234F1Z5", created_at: now() });
  insert("expenses", { id: newId("exp"), number: "EXP-00001", account_code: "6100", vendor_id: vendor, description: "Studio hire — Group Art Class", amount: 1_180_000, gst: 180_000, incurred_on: now().slice(0, 10), status: "submitted", submitted_by: ids.editorId, created_at: now(), updated_at: now() });
  insert("expenses", { id: newId("exp"), number: "EXP-00002", account_code: "6300", vendor_id: null, description: "Hosting & email — monthly", amount: 590_000, gst: 90_000, incurred_on: now().slice(0, 10), status: "submitted", submitted_by: ids.peopleId, created_at: now(), updated_at: now() });
  run("INSERT INTO counters (name, value) VALUES ('employee', ?), ('expense', 2) ON CONFLICT(name) DO UPDATE SET value = excluded.value", n);
}

// `npm run seed`
if (process.argv[1]?.endsWith("seed.ts")) {
  const r = seedIfEmpty();
  console.log(r ? `Seeded. Super admin: admin@kuhu.local / ${r.adminPassword}` : "Database already seeded.");
}
