# KUHU — Private Society Platform

The KUHU ecosystem described in *KUHU Ecosystem Product Blueprint v1.0*. It includes the public website, member portal, real-time community, commerce and an admin command center with accounting and HR. The demo's design (`#0c1828` navy, `#2a547e` blue, `#fae8e0` creme, Cinzel + Plus Jakarta Sans, moonlight glow) is preserved: `public/styles.css` is the original file, unchanged.

## Run it

Requires **Node.js 22.18+** (Node 24 recommended). There are no runtime dependencies to install.

```bash
cd kuhu-platform
npm install          # dev tooling only (TypeScript type-checker)
npm start            # website & member area → http://localhost:3000
                     # staff ERP (separate app) → http://localhost:3001
                     # creates and seeds data/kuhu.db on first run
npm run dev          # same, restarting on file changes
npm test             # 22 end-to-end + unit tests (in-memory database)
npm run typecheck
npm run reset        # wipe and reseed the development database
```

### Demo accounts

| Who | Email | Password |
|---|---|---|
| Super Admin (ERP) | `admin@kuhu.local` | `kuhu-admin-2026` |
| Members by tier | `circle@` · `plus@` · `prive@` · `signature@kuhu.local` | `kuhu-member-2026` |
| Account, no membership | `guest@kuhu.local` | `kuhu-member-2026` |
| Staff roles | `editor@` · `community@` · `moderator@` · `support@` · `partner@` · `accounts@` · `people@kuhu.local` | `kuhu-member-2026` |

Staff sign in at the ERP (**http://localhost:3001/login**), not on the website. Members are refused there.

Offer codes: `WELCOME10`. Invitation: `/invite/FOUNDERS-2026`. Developer tools: `/dev` (mailbox, clock travel, gateway simulator).

## What's included (by blueprint section)

| § | Area | Where |
|---|---|---|
| 2 | Public site: home, story, community, experiences, discover, membership & comparison, events, journal, shop, FAQ, contact, consultations, careers, legal, landing pages, invitations, gifts | `src/routes/public.ts` |
| 2 | Join → verify email → checkout → onboarding → private home; limited state after expiry | `auth.ts`, `checkout.ts`, `member.ts` |
| 3 | Roles vs entitlements as separate layers; 9 built-in roles plus custom roles; editable capability matrix; MFA step-up for sensitive actions | `domain/permissions.ts`, Settings → Roles & permissions |
| 4 | Plan builder: prices, tax, benefits, badges, visibility, trials, rank, entitlements and limits, versions with effective dates and member notification, duplicate, archive, reorder, preview-as-plan, coupons, invitations, gifts, grants | Admin → Plans & Entitlements |
| 5 | Server-side entitlements (`/api/me/entitlements`), default deny, enforced identically by pages, API, websocket and media; cache invalidated on payment, role, plan and sanction changes | `domain/entitlements.ts` |
| 6 | Command center: Overview (MRR, ARR, churn, conversion, revenue, renewals, alerts, content performance), Website Builder, Plans, Members, Community, Moderation, Content Studio, Events, Commerce, **Finance & Accounting**, **People & HR**, Engagement, Support, Settings, Audit | `src/routes/admin/*` |
| 7 | Markdown block editor (images, galleries, video, quotes), autosave, revisions and rollback, review workflow, scheduling, per-piece visibility, SEO and noindex, segmented newsletters | Content Studio |
| 7 | **Media gallery**: choose an image from the gallery or upload a file (button or drag and drop) on any image field; folders, alt text, credit and licence; type checked from the file bytes; signed, expiring links for private originals | `domain/media.ts`, `public/admin.js` |
| 8 | Real-time rooms over an authenticated WebSocket: threads, reactions, mentions, pins, announcements, slow mode, rate limits, capacity, join approval, presence, typing (opt-in), unread counts, search. Keyword rules (exact, normalized, phrase, safe regex, allowlist, variants, severity) with warn, mask, review, block and mute actions; escalating mutes; reports with evidence snapshots; sanctions; appeals | `realtime/hub.ts`, `domain/moderation.ts` |
| 9 | Commerce: products, variants and SKUs, stock reservation, inventory ledger, members-only items, vendor scoping, orders and shipping. Payments through a provider abstraction (sandbox gateway + Razorpay adapter); entitlements activate only from HMAC-verified, idempotent webhooks; GST invoices; refunds with two-person approval; disputes | `domain/payments.ts`, `domain/commerce.ts` |
| 10 | Events, classes, salons and retreats: tier eligibility, capacity, guests, waitlist auto-promotion, cancellation cut-offs, booking codes, door check-in, reminders, attendee CSV | `domain/events.ts` |
| 11 | Member home, profile photo upload, privacy controls, opt-in directory, Passport, billing centre with exact access-through date, receipts, sessions, TOTP MFA, data export and deletion | `member.ts`, `account.ts` |
| 12 | Motion: imperfect morphing blob cursor with a precision dot and "View" label, page transitions, word-by-word headline reveals, parallax, card tilt and sheen, magnetic buttons, image mask reveals, film grain, scroll progress; all disabled under reduced motion or on touch | `public/motion.css`, `public/app.js` |
| 14–16 | Schema covers every domain in §14; security headers and CSP, CSRF, rate limits, scrypt passwords, audit log on every admin change | `src/db/schema.ts` |
| 17–18 | Acceptance criteria and launch gate run as automated tests | `test/acceptance.test.ts` |

**Finance & Accounting**
- Double-entry books with a chart of accounts. Gateway charges, refunds and disputes post automatically; expenses (with receipt images and two-person approval) and payroll post when paid.
- Manual journal entries, gateway settlements and fees.
- Reports: P&L, balance sheet, trial balance and GST summary, with CSV exports (payments, ledger, GST register, P&L) and a gateway webhook log.

**People & HR**
- Departments and employee records with portraits.
- Leave requests and balances; payroll runs (PF, professional tax, indicative TDS, unpaid-leave deductions) with preparer/approver separation, payslips and a bank transfer file.
- Self-service **My HR** page for staff.

## Host it in the cloud (runs 24/7, with your PC switched off)

The repository is ready to deploy as a single Docker container (`Dockerfile`). On a cloud host KUHU runs in **combined mode**, which serves both applications from one address:

- Website & member area → `https://<your-app>.onrender.com`
- Staff ERP → `https://<your-app>.onrender.com/erp`. You can give it its own domain instead by setting `ERP_HOST`.

The SQLite database and uploaded images live on a **persistent disk mounted at `/data`**, so they survive restarts and redeploys. The host's free tiers either sleep or have no disk, so use a paid always-on plan (around US$7–10 a month).

### Render (recommended: one click with `render.yaml`)

1. Push this folder to a GitHub repository. It can be private.
2. Go to [dashboard.render.com](https://dashboard.render.com) → **New** → **Blueprint**. Connect GitHub, pick the repository, then click **Apply**.
3. Render builds the image and creates the service and its 1 GB disk. It also generates `APP_SECRET`, `SEED_ADMIN_PASSWORD` and `SEED_DEMO_PASSWORD`.
4. To find the passwords, open **kuhu → Environment**:
   - `SEED_ADMIN_PASSWORD` signs in `admin@kuhu.local` at `/erp`. You'll be asked to set up two-step verification on first sign-in.
   - `SEED_DEMO_PASSWORD` signs in every other demo account, such as `plus@kuhu.local` at `/enter`.

Every push to the repository redeploys the site automatically. The data on the disk is kept.

### Railway

**New Project → Deploy from GitHub repo**. `railway.json` makes Railway build with the Dockerfile. Then:

1. In the service, open **Settings → Volumes**, add a volume and mount it at `/data`.
2. Add these variables: `APP_SECRET` (a long random string), `SEED_ADMIN_PASSWORD`, `SEED_DEMO_PASSWORD`, `DEMO_MODE=true`.
3. Open **Settings → Networking → Generate Domain**.

### Fly.io

```sh
fly launch --copy-config --no-deploy
fly volumes create kuhu_data --size 1 --region sin
fly secrets set APP_SECRET=<random> SEED_ADMIN_PASSWORD=<pw> SEED_DEMO_PASSWORD=<pw>
fly deploy
```

### Any VPS with Docker

```sh
docker build -t kuhu .
docker run -d --restart=always -p 80:3000 -v kuhu-data:/data \
  -e APP_SECRET=<random> -e SEED_ADMIN_PASSWORD=<pw> -e SEED_DEMO_PASSWORD=<pw> \
  -e DEMO_MODE=true -e BASE_URL=https://your-domain kuhu
```

Put a TLS proxy such as Caddy or nginx in front of it.

**Cloud settings reference:**
- `APP_MODE=combined`, `ERP_PATH=/erp` and `ERP_HOST`: run both applications from one address (set in the Dockerfile).
- `BASE_URL`: the public address. It's detected automatically on Render, Railway and Fly.io.
- `DEMO_MODE=true`: keeps sandbox payments and instant sign-up verification. Remove it once Razorpay and an email provider are connected (see *Before going live*).

## Publish it on the internet (from this PC)

`npm run host` (or `powershell -ExecutionPolicy Bypass -File host-public.ps1`) publishes KUHU through **Tailscale Funnel**:

- Website & member area → `https://<this-pc>.<tailnet>.ts.net`
- Staff ERP → `https://<this-pc>.<tailnet>.ts.net:8443`

It runs in **production mode** with `DEMO_MODE=true`:
- **Production protections:** developer tools off, secure cookies, HSTS, and staff two-step verification required.
- **Demo allowances:** sandbox payments still work, and new sign-ups are verified instantly because no email provider is connected.

On first run it replaces every well-known demo password and saves the new ones to `data/public-credentials.json`. The links are written to `data/public-urls.txt`. Close the window and run `tailscale funnel reset` to unpublish.

The first time, Tailscale may ask you to enable Funnel for your tailnet. Open the link it prints and approve it.

**Why not Vercel?** Vercel runs short-lived serverless functions. KUHU needs things Vercel can't provide:
- an always-on server for WebSocket chat;
- a database and uploads that persist on disk;
- background jobs;
- two applications running side by side.

For permanent hosting, see *Host it in the cloud* above.

## Two applications, one platform

| | Website & member area | Staff ERP |
|---|---|---|
| Address (local) | `PORT` (3000) / `BASE_URL` | `ERP_PORT` (3001) / `ERP_BASE_URL` — e.g. `https://erp.kuhu.com` |
| Address (cloud, combined mode) | `https://<host>/` | `https://<host>/erp` or `ERP_HOST` |
| Sign-in | `/enter` (members) | `/login` (staff only, MFA) |
| Session cookies | `kuhu_sid`, `kuhu_csrf` | `kuhu_erp_sid`, `kuhu_erp_csrf` (separate) |
| Design | KUHU luxury theme (`styles.css` unchanged + motion) | Enterprise interface (`erp.css`): navy sidebar, light/dark workspace |
| Admin routes | none (`/admin` is 404) | everything under `/admin` |

The ERP opens drafts and plan previews on the website using signed 30-minute preview passes, because the two origins don't share a session.

## Architecture

- **Node.js + TypeScript modular monolith**, run directly by Node's built-in type stripping. No build step and **no runtime npm dependencies**: HTTP, SQLite (`node:sqlite`), crypto and the WebSocket server are built in or implemented here.
- **Server-rendered pages** for public, member and admin areas. The site works without JavaScript; scripts only enhance it. Access checks happen on the server for every request.
- **Database:** SQLite with ordered migrations. The SQL is kept portable (TEXT ids, ISO timestamps, integer paise) for a move to PostgreSQL or MySQL.

## Before going live (blueprint §15–16)

1. Set `NODE_ENV=production`, a long random `APP_SECRET`, and `BASE_URL`. Production forces staff MFA, secure cookies and HSTS, and disables `/dev` and the sandbox gateway.
2. Payments: set `PAYMENT_PROVIDER=razorpay` with keys and a webhook secret, and register `/webhooks/payments/razorpay`. Confirm current e-mandate rules and test in Razorpay test mode first.
3. Email: connect a transactional provider in `sendEmail()` (`src/domain/notify.ts`).
4. Run behind a TLS reverse proxy. Back up `data/` (database and uploads). For more than one instance, move to PostgreSQL and Redis-backed rate limits and pub/sub.
5. Have qualified counsel and a CA review the privacy policy, terms, GST, TDS and payroll treatment, and DPDP Act obligations.
