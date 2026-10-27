import { config } from "../config.ts";
import { run, update } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { fmtDate, money } from "../lib/format.ts";
import { HttpError, type Context, type Router } from "../lib/http.ts";
import { html, raw } from "../lib/html.ts";
import { audit } from "../domain/audit.ts";
import { completeMockCheckout, getCheckout, handleWebhook, startGiftCheckout, startMembershipCheckout } from "../domain/payments.ts";
import { getPlanBySlug, type PlanRow } from "../domain/plans.ts";
import { activateMembership, hadTrial, quote, scheduleDowngrade, startTrial, type Interval } from "../domain/subscriptions.ts";
import { bareDocument, publicPage } from "../views/layout.ts";
import { csrf, field, hero } from "../views/ui.ts";
import { ent, requireUser, requireVerified } from "./guards.ts";
import { purchasablePlans, validInvitation } from "./public.ts";

const intervalOf = (v: unknown): Interval => (v === "year" ? "year" : "month");

function requireBuyer(ctx: Context) {
  if (!ctx.user) {
    ctx.redirect(`/join?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
    return;
  }
  requireVerified(ctx);
}

function purchasablePlan(ctx: Context, slug: string): PlanRow {
  const plan = purchasablePlans(ctx).find((p) => p.slug === slug);
  if (!plan) throw new HttpError(404, "This membership isn't available. If you have an invitation, open your invitation link first.");
  return plan;
}

const row = (label: string, value: string, cls = "") => html`<div class="quote-row ${cls}"><span>${label}</span><span>${value}</span></div>`;

export function registerCheckout(r: Router) {
  r.post("/checkout/gift", requireBuyer, async (ctx) => {
    const plan = getPlanBySlug(ctx.str("plan", 60));
    const email = ctx.str("email", 200).toLowerCase();
    if (!plan || plan.status !== "published" || plan.visibility !== "public") throw new HttpError(400, "Please choose a membership to gift.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { ctx.setFlash("Please enter your recipient's email address.", "error"); return ctx.redirect("/membership/gift"); }
    const name = ctx.str("name", 60);
    const { redirect } = await startGiftCheckout(ctx.user!.id, plan.id, intervalOf(ctx.str("interval")), email, `${name ? `Dear ${name}, ` : ""}${ctx.str("message", 400)}`.trim());
    ctx.redirect(redirect);
  });

  r.get("/checkout/:plan", requireBuyer, (ctx) => {
    const plan = purchasablePlan(ctx, ctx.params.plan);
    const interval = intervalOf(ctx.query.get("interval"));
    const coupon = (ctx.query.get("coupon") ?? "").trim().slice(0, 40);
    const q = quote(ctx.user!.id, plan, interval, coupon);
    const canTrial = plan.trial_days > 0 && !hadTrial(ctx.user!.id) && !ent(ctx).membership;
    const heading = { new: `Join ${plan.label}`, upgrade: `Upgrade to ${plan.label}`, downgrade: `Change to ${plan.label}`, same: `You're already ${plan.label}`, renew: `Renew ${plan.label}` }[q.kind];

    ctx.html(publicPage(ctx, { title: heading, page: "membership", noindex: true }, html`
${hero("Membership", heading, plan.long_copy)}
<section class="section container"><div class="split">
  <div class="panel">
    <h2>Billing</h2>
    <div class="interval-switch">${(["month", "year"] as const).map((i) => html`<a class="filter-chip ${interval === i ? "active" : ""}" href="/checkout/${plan.slug}?interval=${i}${coupon ? `&coupon=${encodeURIComponent(coupon)}` : ""}">${i === "month" ? `Monthly · ${money(plan.monthly_price)}` : `Annual · ${money(plan.annual_price)}`}</a>`)}</div>
    ${q.kind === "same" ? html`<div class="notice">Your ${plan.label} membership is active through ${fmtDate(q.existing?.current_period_end)}. <a href="/account/membership">Manage membership</a></div>` : ""}
    ${q.kind === "downgrade" ? html`<div class="notice">Downgrades take effect at the end of your current period (${fmtDate(q.existing?.current_period_end)}). You keep your ${q.existingPlan?.label} benefits until then, and your next renewal will be ${money(q.price)}.</div>` : ""}
    ${q.kind === "upgrade" ? html`<div class="notice">Your upgrade starts immediately. Unused time on ${q.existingPlan?.label} is credited below.</div>` : ""}
    ${q.kind === "renew" ? html`<div class="notice">Your renewal is due. Paying now restores your membership straight away.</div>` : ""}
    ${q.kind !== "same" && q.kind !== "downgrade" ? html`
    <form method="get" action="/checkout/${plan.slug}" class="coupon-form"><input type="hidden" name="interval" value="${interval}">
      ${field({ label: "Offer code", name: "coupon", value: coupon, placeholder: "WELCOME10" })}<button class="btn small" type="submit">Apply</button></form>
    ${q.couponError ? html`<p class="form-error" role="alert">${q.couponError}</p>` : q.coupon ? html`<p class="form-ok">${q.coupon.description || "Offer applied."}</p>` : ""}` : ""}
  </div>
  <aside class="panel quote" aria-live="polite">
    <h2>Summary</h2>
    ${row(`KUHU ${plan.label} · ${interval === "year" ? "annual" : "monthly"}`, money(q.price))}
    ${q.credit ? row("Credit for unused time", `− ${money(q.credit)}`) : ""}
    ${q.discount ? row(`Offer ${q.coupon?.code}`, `− ${money(q.discount)}`) : ""}
    ${q.kind === "downgrade" ? row("Due today", money(0), "total") : html`
    ${row(plan.tax_behavior === "inclusive" ? "Includes GST (18%)" : "GST (18%)", money(q.tax), "muted")}
    ${row("Due today", money(q.total), "total")}`}
    <p class="hint">${q.kind === "downgrade" ? "" : `Renews ${interval === "year" ? "annually" : "monthly"} at ${money(q.price)} unless canceled. Cancel any time; access continues through the paid period.`}</p>
    ${q.kind === "same" ? "" : html`<form method="post" action="/checkout/${plan.slug}">${csrf(ctx)}<input type="hidden" name="interval" value="${interval}"><input type="hidden" name="coupon" value="${q.coupon?.code ?? ""}">
      <button class="btn primary wide" type="submit">${q.kind === "downgrade" ? `Schedule change to ${plan.label}` : q.total === 0 ? "Confirm" : `Continue to secure payment · ${money(q.total)}`}</button></form>`}
    ${canTrial ? html`<form method="post" action="/checkout/${plan.slug}/trial" class="trial-form">${csrf(ctx)}<button class="btn ghost wide" type="submit">Or start a ${plan.trial_days}-day free trial</button></form>` : ""}
    <p class="secure-note">Payments are processed by our payment partner. KUHU never stores card or UPI details.</p>
  </aside>
</div></section>`));
  });

  r.post("/checkout/:plan", requireBuyer, async (ctx) => {
    const plan = purchasablePlan(ctx, ctx.params.plan);
    const q = quote(ctx.user!.id, plan, intervalOf(ctx.str("interval")), ctx.str("coupon", 40)); // always recomputed server-side
    if (q.kind === "same") return ctx.redirect("/account/membership");
    if (q.kind === "downgrade") {
      scheduleDowngrade(q.existing!.id, plan.id, q.interval, ctx.user!.id);
      ctx.setFlash(`Your change to ${plan.label} is scheduled for ${fmtDate(q.existing!.current_period_end)}.`);
      return ctx.redirect("/account/membership");
    }
    if (q.couponError) { ctx.setFlash(q.couponError, "error"); return ctx.redirect(`/checkout/${plan.slug}?interval=${q.interval}`); }
    const { redirect } = await startMembershipCheckout(ctx.user!.id, q);
    ctx.redirect(redirect);
  });

  r.post("/checkout/:plan/trial", requireBuyer, (ctx) => {
    const plan = purchasablePlan(ctx, ctx.params.plan);
    try { startTrial(ctx.user!.id, plan); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); return ctx.redirect(`/checkout/${plan.slug}`); }
    ctx.setFlash(`Your ${plan.trial_days}-day ${plan.label} trial has begun.`);
    ctx.redirect(ctx.user!.onboarded ? "/home" : "/onboarding");
  });

  r.get("/checkout/status/:id", requireUser, (ctx) => {
    const cs = getCheckout(ctx.params.id);
    if (!cs || cs.user_id !== ctx.user!.id) throw new HttpError(404, "Checkout not found.");
    const done = cs.status === "completed";
    const next = cs.kind === "membership" ? (ctx.user!.onboarded ? "/home" : "/onboarding") : cs.kind === "order" ? `/orders/${cs.order_id}` : "/account/membership";
    const body = done
      ? hero("Thank you", "Payment confirmed.", cs.kind === "membership" ? "Your membership is active. Let's set up your space." : cs.kind === "gift" ? "Your gift is on its way to your recipient." : "Your order is confirmed.", html`<a class="btn primary" href="${next}">Continue</a>`)
      : cs.status === "open"
        ? hero("One moment", "Confirming your payment…", "We activate benefits as soon as our payment partner confirms the payment. This usually takes a few seconds.", html`<a class="btn" href="/checkout/status/${cs.id}">Refresh</a>`)
        : hero("Not completed", cs.status === "expired" ? "This checkout expired." : "The payment didn't go through.", cs.failure_reason === "amount_mismatch" ? "Something didn't match on our side, so nothing was activated and any charge will be refunded automatically." : `${cs.failure_reason ?? "No money was taken."} You can try again.`, html`<a class="btn primary" href="${cs.kind === "membership" ? "/membership" : cs.kind === "order" ? "/cart" : "/membership/gift"}">Try again</a>`);
    ctx.html(publicPage(ctx, { title: "Checkout", noindex: true }, html`<div data-checkout-status="${cs.id}" data-status="${cs.status}" data-next="${next}">${body}</div>`));
  });

  // ---- built-in sandbox gateway (stands in for a provider-hosted checkout) ----
  r.get("/mock-gateway/pay/:id", requireUser, (ctx) => {
    if (config.isProd && !config.demoMode) throw new HttpError(404, "Not found.");
    const cs = getCheckout(ctx.params.id);
    if (!cs || cs.user_id !== ctx.user!.id) throw new HttpError(404, "Payment session not found.");
    if (cs.status !== "open") return ctx.redirect(`/checkout/status/${cs.id}`);
    ctx.html(bareDocument(ctx, "Secure payment", html`<div class="gateway">
  <div class="gateway-card">
    <div class="gateway-brand"><span class="gateway-logo">◈</span> KUHU Pay <span class="gateway-sandbox">Sandbox</span></div>
    <p class="gateway-merchant">Paying <strong>KUHU Private Society</strong></p>
    <p class="gateway-amount">${money(cs.total, cs.currency)}</p>
    <p class="gateway-ref">Order ${cs.provider_ref}</p>
    <form method="post" action="/mock-gateway/pay/${cs.id}">${csrf(ctx)}
      <fieldset class="gateway-methods"><legend>Payment method</legend>
        <label><input type="radio" name="method" value="upi" checked> UPI</label>
        <label><input type="radio" name="method" value="card"> Card</label>
        <label><input type="radio" name="method" value="netbanking"> Netbanking</label>
      </fieldset>
      <button class="gateway-pay" name="outcome" value="success" type="submit">Pay ${money(cs.total, cs.currency)}</button>
      <button class="gateway-fail" name="outcome" value="fail" type="submit">Simulate a declined payment</button>
    </form>
    <p class="gateway-note">This sandbox imitates a provider-hosted checkout. On payment it sends a signed webhook to KUHU — the only way benefits are activated. No real money moves.</p>
  </div></div>`, "gateway-page"));
  });

  r.post("/mock-gateway/pay/:id", requireUser, async (ctx) => {
    if (config.isProd && !config.demoMode) throw new HttpError(404, "Not found.");
    const cs = getCheckout(ctx.params.id);
    if (!cs || cs.user_id !== ctx.user!.id) throw new HttpError(404, "Payment session not found.");
    const method = ["upi", "card", "netbanking"].includes(ctx.str("method")) ? ctx.str("method") : "upi";
    await completeMockCheckout(cs.id, ctx.str("outcome") === "fail" ? "fail" : "success", method);
    ctx.redirect(`/checkout/status/${cs.id}`);
  });

  r.get("/checkout/razorpay/:id", requireUser, (ctx) => {
    const cs = getCheckout(ctx.params.id);
    if (!cs || cs.user_id !== ctx.user!.id || cs.provider !== "razorpay") throw new HttpError(404, "Payment session not found.");
    ctx.html(bareDocument(ctx, "Secure payment", html`${hero("Secure payment", money(cs.total), "Opening our payment partner…")}
<div id="razorpay-config" data-key="${config.razorpay.keyId}" data-order="${cs.provider_ref}" data-amount="${cs.total}" data-currency="${cs.currency}" data-name="KUHU" data-email="${ctx.user!.email}" data-return="/checkout/status/${cs.id}"></div>
<noscript><p class="container">JavaScript is required for the payment window. <a href="/membership">Return</a></p></noscript>
${raw('<script src="https://checkout.razorpay.com/v1/checkout.js" defer></script><script src="/static/razorpay.js" defer></script>')}`));
  });

  r.post("/webhooks/payments/:provider", (ctx) => {
    const res = handleWebhook(ctx.params.provider, ctx.rawBody, ctx.req.headers);
    ctx.json(res.body, res.status);
  });

  // ---- invitations & gifts ----
  r.post("/invite/:code/redeem", requireBuyer, (ctx) => {
    const inv = validInvitation(ctx.params.code);
    if (!inv || inv.kind !== "invite") throw new HttpError(404, "This invitation is no longer valid.");
    if (!inv.duration_days || !inv.plan_id) return ctx.redirect(`/invite/${inv.code}`);
    if (inv.email && inv.email.toLowerCase() !== ctx.user!.email) throw new HttpError(403, "This invitation was issued to a different email address.");
    activateMembership({ userId: ctx.user!.id, planId: inv.plan_id, interval: "month", source: "invite", days: inv.duration_days, note: `Invitation ${inv.code}` });
    run("UPDATE invitations SET uses = uses + 1, redeemed_by = ?, redeemed_at = ? WHERE id = ?", ctx.user!.id, clock.iso(), inv.id);
    audit(ctx.user!.id, "invitation.redeemed", { type: "invitation", id: inv.id });
    ctx.setFlash("Welcome to KUHU.");
    ctx.redirect(ctx.user!.onboarded ? "/home" : "/onboarding");
  });

  r.post("/gift/:code/redeem", requireBuyer, (ctx) => {
    const inv = validInvitation(ctx.params.code);
    if (!inv || inv.kind !== "gift" || !inv.plan_id) throw new HttpError(404, "This gift code has already been redeemed or has expired.");
    activateMembership({ userId: ctx.user!.id, planId: inv.plan_id, interval: "month", source: "gift", days: inv.duration_days ?? 30, note: `Gift ${inv.code}` });
    update("invitations", inv.id, { uses: inv.uses + 1, redeemed_by: ctx.user!.id, redeemed_at: clock.iso() });
    audit(ctx.user!.id, "gift.redeemed", { type: "invitation", id: inv.id });
    ctx.setFlash("Your gift membership is active. Enjoy KUHU.");
    ctx.redirect(ctx.user!.onboarded ? "/home" : "/onboarding");
  });
}
