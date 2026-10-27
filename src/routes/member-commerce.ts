import { all, parseJson } from "../db/index.ts";
import { fmtDate, fmtDateTime, money } from "../lib/format.ts";
import { HttpError, type Router } from "../lib/http.ts";
import { html } from "../lib/html.ts";
import {
  addToCart, canPurchase, cartLines, cartTotals, createOrderFromCart, getOrder, getProduct, getProductBySlug, listProducts,
  getVariant, orderItems, ordersFor, productVariants, setCartQty,
} from "../domain/commerce.ts";
import { hasFeature } from "../domain/entitlements.ts";
import { startOrderCheckout } from "../domain/payments.ts";
import { memberPage } from "../views/layout.ts";
import { cardImage } from "../views/media.ts";
import { mediaUrlById } from "../domain/media.ts";
import { backLink, card, csrf, emptyState, field, pageHead, statusPill, table } from "../views/ui.ts";
import { ent, requireFeature, requireUser, requireVerified } from "./guards.ts";

export function registerMemberCommerce(r: Router) {
  r.get("/marketplace", requireFeature("marketplace", { allowPreview: true }), (ctx) => {
    const e = ent(ctx);
    const full = hasFeature(e, "marketplace");
    const category = ctx.query.get("category") ?? "";
    const products = listProducts({ includeMembersOnly: true, category: category || undefined });
    const cats = [...new Set(listProducts({ includeMembersOnly: true }).map((p) => p.category))];
    ctx.html(memberPage(ctx, e, { title: "Marketplace", active: "marketplace" }, html`
${pageHead("Marketplace", full ? "Members-only objects, experiences and partner offers." : "You're previewing the marketplace. Members-only pieces open with Plus and above.", html`<a class="btn small" href="/cart">Your bag</a><a class="btn small ghost" href="/orders">Orders</a>`)}
<div class="filter-row spaced">${["", ...cats].map((c) => html`<a class="filter-chip ${category === c ? "active" : ""}" href="/marketplace${c ? `?category=${encodeURIComponent(c)}` : ""}">${c || "All"}</a>`)}</div>
<div class="cards-grid">${products.map((p) => card({
      image: cardImage(p.image_media_id, p.name), symbol: p.symbol, title: p.name, href: `/marketplace/${p.slug}`, locked: !canPurchase(p, e),
      meta: [p.category, p.min_price !== null ? `from ${money(p.min_price)}` : "", ...(p.members_only ? ["Members"] : []), ...(p.partner_id ? ["Partner"] : [])], body: p.description,
    }))}</div>`));
  });

  r.get("/marketplace/:slug", requireFeature("marketplace", { allowPreview: true }), (ctx) => {
    const e = ent(ctx);
    const p = getProductBySlug(ctx.params.slug);
    if (!p || p.status !== "active") throw new HttpError(404, "This item isn't available.");
    const variants = productVariants(p.id);
    const buyable = canPurchase(p, e);
    const partner = p.partner_id ? all<{ display_name: string }>("SELECT display_name FROM user_profiles WHERE user_id = ?", p.partner_id)[0]?.display_name : null;
    ctx.html(memberPage(ctx, e, { title: p.name, active: "marketplace" }, html`
${backLink("/marketplace", "Marketplace")}
<div class="split">
  <div class="panel product-visual" data-reveal>${mediaUrlById(p.image_media_id) ? html`<img src="${mediaUrlById(p.image_media_id)}" alt="${p.name}" class="product-image">` : html`<span class="card-symbol big">${p.symbol}</span>`}</div>
  <div class="panel" data-reveal><span class="eyebrow">${p.category}${partner ? ` · by ${partner}` : ""}</span><h1 class="article-title">${p.name}</h1><p>${p.description}</p>
    ${partner ? html`<p class="hint">Partner offer — sold and fulfilled by ${partner}. KUHU may receive a commission.</p>` : ""}
    ${!buyable ? html`<div class="notice">Reserved for members with full marketplace access. <a href="/membership">Compare tiers</a></div>` : e.preview ? "" : html`
    <form method="post" action="/cart/add" class="form-grid">${csrf(ctx)}<input type="hidden" name="back" value="/marketplace/${p.slug}">
      ${field({ label: "Option", name: "variant", type: "select", required: true, options: variants.map((v) => [v.id, `${v.name} — ${money(v.price)}${v.stock !== null && v.stock <= 0 ? " (sold out)" : v.stock !== null && v.stock <= 3 ? ` (only ${v.stock} left)` : ""}`] as [string, string]) })}
      ${field({ label: "Quantity", name: "qty", type: "number", value: 1, min: 1, max: 10 })}
      <div class="form-actions full"><button class="btn primary" type="submit">Add to bag</button></div></form>`}
  </div>
</div>`));
  });

  r.post("/cart/add", requireUser, (ctx) => {
    const variant = getVariant(ctx.str("variant", 60));
    if (!variant || !variant.active) throw new HttpError(404, "Item not found.");
    const product = getProduct(variant.product_id)!;
    if (!canPurchase(product, ent(ctx))) throw new HttpError(403, "This item is reserved for members with marketplace access.");
    if (variant.stock !== null && variant.stock <= 0) { ctx.setFlash("Sorry — that option is sold out.", "error"); return ctx.redirect(`/shop/${product.slug}`); }
    addToCart(ctx.user!.id, variant.id, ctx.int("qty", 1));
    ctx.setFlash(`${product.name} added to your bag.`);
    ctx.redirect("/cart");
  });

  r.post("/cart/update", requireUser, (ctx) => {
    setCartQty(ctx.user!.id, ctx.str("variant", 60), ctx.int("qty", 0));
    ctx.redirect("/cart");
  });

  r.get("/cart", requireUser, (ctx) => {
    const lines = cartLines(ctx.user!.id);
    const t = cartTotals(lines);
    ctx.html(memberPage(ctx, ent(ctx), { title: "Your bag", active: "marketplace" }, html`
${pageHead("Your bag", lines.length ? `${lines.reduce((s, l) => s + l.qty, 0)} item(s)` : null)}
${lines.length ? html`<div class="split wide-left">
  <section class="panel">${table(["Item", "Price", "Quantity", "Total"], lines.map((l) => [
      html`<strong>${l.product.name}</strong><span class="hint">${l.variant.name} · ${l.product.type}</span>`, money(l.variant.price),
      html`<form method="post" action="/cart/update" class="qty-form">${csrf(ctx)}<input type="hidden" name="variant" value="${l.variant.id}"><label class="sr-only" for="q-${l.variant.id}">Quantity</label><input id="q-${l.variant.id}" class="input qty" type="number" name="qty" min="0" max="10" value="${l.qty}"><button class="btn small ghost" type="submit">Update</button></form>`,
      money(l.lineTotal),
    ]))}</section>
  <form class="panel quote" method="post" action="/cart/checkout">${csrf(ctx)}<h2>Summary</h2>
    <div class="quote-row"><span>Items</span><span>${money(t.subtotal)}</span></div>
    ${t.needsShipping ? html`<div class="quote-row"><span>Shipping</span><span>${money(t.shipping)}</span></div>` : ""}
    <div class="quote-row muted"><span>Includes GST</span><span>${money(t.tax)}</span></div>
    <div class="quote-row total"><span>Total</span><span>${money(t.total)}</span></div>
    ${t.needsShipping ? html`<fieldset class="address"><legend>Delivery address</legend><div class="form-grid">
      ${field({ label: "Full name", name: "name", required: true, autocomplete: "name", value: ctx.user!.displayName })}
      ${field({ label: "Phone", name: "phone", required: true, autocomplete: "tel" })}
      ${field({ label: "Address", name: "line1", required: true, autocomplete: "address-line1", full: true })}
      ${field({ label: "City", name: "city", required: true, autocomplete: "address-level2" })}
      ${field({ label: "PIN code", name: "pin", required: true, autocomplete: "postal-code", pattern: "\\d{6}" })}
    </div></fieldset>` : ""}
    <button class="btn primary wide" type="submit">Continue to secure payment</button>
    <p class="secure-note">Items are held for 30 minutes while you pay.</p>
  </form></div>` : emptyState("Your bag is empty.", html`<a class="btn small" href="/shop">Visit the shop</a>`)}`));
  });

  r.post("/cart/checkout", requireVerified, async (ctx) => {
    const address = { name: ctx.str("name", 100), phone: ctx.str("phone", 20), line1: ctx.str("line1", 200), city: ctx.str("city", 60), pin: ctx.str("pin", 6) };
    const lines = cartLines(ctx.user!.id);
    if (cartTotals(lines).needsShipping && (!address.line1 || !address.city || !/^\d{6}$/.test(address.pin))) { ctx.setFlash("Please complete your delivery address.", "error"); return ctx.redirect("/cart"); }
    let order;
    try { order = createOrderFromCart(ctx.user!.id, ent(ctx), address); }
    catch (e) { ctx.setFlash((e as Error).message, "error"); return ctx.redirect("/cart"); }
    const { redirect } = await startOrderCheckout(ctx.user!.id, order);
    ctx.redirect(redirect);
  });

  r.get("/orders", requireUser, (ctx) => {
    const orders = ordersFor(ctx.user!.id);
    ctx.html(memberPage(ctx, ent(ctx), { title: "Orders", active: "marketplace" }, html`
${pageHead("Orders")}
${table(["Order", "Placed", "Status", "Total", ""], orders.map((o) => [o.number, fmtDate(o.created_at), statusPill(o.status), money(o.total), html`<a href="/orders/${o.id}">View</a>`]), { empty: "No orders yet." })}`));
  });

  r.get("/orders/:id", requireUser, (ctx) => {
    const o = getOrder(ctx.params.id);
    if (!o || o.user_id !== ctx.user!.id || o.status === "pending") throw new HttpError(404, "Order not found.");
    const items = orderItems(o.id);
    const shipments = all<{ carrier: string; tracking: string; created_at: string }>("SELECT * FROM shipments WHERE order_id = ?", o.id);
    const addr = parseJson<Record<string, string>>(o.address, {});
    const paid = !["pending", "canceled", "refunded"].includes(o.status);
    ctx.html(memberPage(ctx, ent(ctx), { title: `Order ${o.number}`, active: "marketplace" }, html`
${backLink("/orders", "Orders")}
${pageHead(`Order ${o.number}`, html`Placed ${fmtDateTime(o.created_at)} · ${statusPill(o.status)}`)}
<div class="split wide-left">
  <section class="panel">${table(["Item", "Qty", "Price", ""], items.map((i) => {
      const prod = getProduct(i.product_id);
      return [i.name, i.qty, money(i.unit_price * i.qty), prod?.type === "digital" && paid ? html`<a class="btn small" href="/orders/${o.id}/download/${i.id}">Download</a>` : prod?.type === "experience" ? html`<span class="hint">We'll contact you to schedule</span>` : ""];
    }))}
    ${shipments.map((s) => html`<p class="notice">Shipped ${fmtDate(s.created_at)} via ${s.carrier} · tracking ${s.tracking}</p>`)}</section>
  <aside class="panel quote"><h2>Summary</h2>
    <div class="quote-row"><span>Items (excl. GST)</span><span>${money(o.subtotal)}</span></div><div class="quote-row"><span>GST</span><span>${money(o.tax)}</span></div>
    ${o.shipping ? html`<div class="quote-row"><span>Shipping</span><span>${money(o.shipping)}</span></div>` : ""}<div class="quote-row total"><span>Total</span><span>${money(o.total)}</span></div>
    ${addr.line1 ? html`<h3 class="section-sub">Delivery</h3><p>${addr.name}<br>${addr.line1}<br>${addr.city} ${addr.pin}</p>` : ""}
    <p class="hint">Need help with this order? <a href="/contact">Contact care</a> and quote ${o.number}.</p></aside>
</div>`));
  });

  r.get("/orders/:id/download/:item", requireUser, (ctx) => {
    const o = getOrder(ctx.params.id);
    const item = o && orderItems(o.id).find((i) => i.id === ctx.params.item);
    if (!o || !item || o.user_id !== ctx.user!.id || ["pending", "canceled", "refunded"].includes(o.status) || getProduct(item.product_id)?.type !== "digital") throw new HttpError(404, "Download not available.");
    ctx.send(200, `${item.name}\n\nThank you for your purchase (order ${o.number}).\nYour audio practices would be delivered here from private storage via a signed link.\n`, "text/plain; charset=utf-8", { "Content-Disposition": `attachment; filename="${item.sku}.txt"` });
  });

}
