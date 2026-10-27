import { all, insert, nextCounter, one, run, tx, update } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { newId } from "../lib/security.ts";
import { audit } from "./audit.ts";
import { hasFeature, type Entitlements } from "./entitlements.ts";
import { notify } from "./notify.ts";

export interface ProductRow {
  id: string; slug: string; name: string; description: string; type: "physical" | "digital" | "service" | "experience" | "bundle";
  category: string; symbol: string; image_media_id: string | null; members_only: number; status: "draft" | "active" | "archived";
  partner_id: string | null; tax_rate_bps: number; shipping_fee: number; created_at: string; updated_at: string;
}
export interface VariantRow { id: string; product_id: string; sku: string; name: string; price: number; stock: number | null; active: number; created_at: string }
export interface OrderRow {
  id: string; number: string; user_id: string; status: string; subtotal: number; tax: number; shipping: number; total: number;
  currency: string; address: string; notes: string; stock_reserved: number; created_at: string; updated_at: string; paid_at: string | null;
}
export interface OrderItemRow { id: string; order_id: string; product_id: string; variant_id: string; name: string; sku: string; qty: number; unit_price: number; tax_rate_bps: number; partner_id: string | null }

export const ORDER_FLOW: Record<string, string[]> = {
  pending: ["canceled"],
  paid: ["fulfilled", "shipped", "canceled"],
  fulfilled: ["shipped", "delivered"],
  shipped: ["delivered"],
  delivered: [],
  canceled: [],
  refunded: [],
};

export const getProduct = (id: string) => one<ProductRow>("SELECT * FROM products WHERE id = ?", id);
export const getProductBySlug = (slug: string) => one<ProductRow>("SELECT * FROM products WHERE slug = ?", slug);
export const getVariant = (id: string) => one<VariantRow>("SELECT * FROM product_variants WHERE id = ?", id);
export const productVariants = (productId: string, activeOnly = true) =>
  all<VariantRow>(`SELECT * FROM product_variants WHERE product_id = ? ${activeOnly ? "AND active = 1" : ""} ORDER BY price`, productId);
export const getOrder = (id: string) => one<OrderRow>("SELECT * FROM orders WHERE id = ?", id);
export const orderItems = (orderId: string) => all<OrderItemRow>("SELECT * FROM order_items WHERE order_id = ?", orderId);

export function listProducts(opts: { includeMembersOnly: boolean; category?: string }) {
  return all<ProductRow & { min_price: number | null }>(
    `SELECT p.*, (SELECT MIN(price) FROM product_variants v WHERE v.product_id = p.id AND v.active = 1) AS min_price
       FROM products p WHERE p.status = 'active' ${opts.includeMembersOnly ? "" : "AND p.members_only = 0"}
       ${opts.category ? "AND p.category = ?" : ""} ORDER BY p.members_only, p.name`,
    ...(opts.category ? [opts.category] : []),
  );
}

/** Marketplace "preview" entitlement can browse; purchasing members-only items needs full access. */
export function canPurchase(product: ProductRow, ent: Entitlements): boolean {
  if (product.status !== "active") return false;
  if (!product.members_only) return true;
  return hasFeature(ent, "marketplace");
}

// ---------------- cart ----------------
export function addToCart(userId: string, variantId: string, qty: number) {
  const v = getVariant(variantId);
  if (!v || !v.active) throw new Error("This item is no longer available.");
  qty = Math.max(1, Math.min(10, qty));
  run(`INSERT INTO cart_items (user_id, variant_id, qty, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, variant_id) DO UPDATE SET qty = MIN(10, cart_items.qty + excluded.qty)`, userId, variantId, qty, clock.iso());
}

export function setCartQty(userId: string, variantId: string, qty: number) {
  if (qty <= 0) run("DELETE FROM cart_items WHERE user_id = ? AND variant_id = ?", userId, variantId);
  else run("UPDATE cart_items SET qty = ? WHERE user_id = ? AND variant_id = ?", Math.min(10, qty), userId, variantId);
}

export interface CartLine { variant: VariantRow; product: ProductRow; qty: number; lineTotal: number }

export function cartLines(userId: string): CartLine[] {
  return all<{ variant_id: string; qty: number }>("SELECT variant_id, qty FROM cart_items WHERE user_id = ? ORDER BY created_at", userId)
    .map((c) => {
      const variant = getVariant(c.variant_id)!;
      const product = getProduct(variant.product_id)!;
      return { variant, product, qty: c.qty, lineTotal: variant.price * c.qty };
    });
}

export const cartCount = (userId: string) => one<{ n: number }>("SELECT COALESCE(SUM(qty), 0) AS n FROM cart_items WHERE user_id = ?", userId)?.n ?? 0;

/** Prices are GST-inclusive; tax is the included component. Shipping is the largest physical item fee. */
export function cartTotals(lines: CartLine[]) {
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const tax = lines.reduce((s, l) => s + Math.round((l.lineTotal * l.product.tax_rate_bps) / (10_000 + l.product.tax_rate_bps)), 0);
  const shipping = lines.filter((l) => l.product.type === "physical").reduce((m, l) => Math.max(m, l.product.shipping_fee), 0);
  return { subtotal, tax, shipping, total: subtotal + shipping, needsShipping: lines.some((l) => l.product.type === "physical") };
}

/** Creates a pending order and reserves stock atomically. Stock is released if payment fails or expires. */
export function createOrderFromCart(userId: string, ent: Entitlements, address: Record<string, string>): OrderRow {
  return tx(() => {
    const lines = cartLines(userId);
    if (!lines.length) throw new Error("Your bag is empty.");
    for (const l of lines) {
      if (!canPurchase(l.product, ent)) throw new Error(`${l.product.name} is reserved for members with marketplace access.`);
      if (!l.variant.active) throw new Error(`${l.product.name} is no longer available.`);
      if (l.variant.stock !== null && l.variant.stock < l.qty) throw new Error(`Only ${l.variant.stock} left of ${l.product.name} (${l.variant.name}).`);
    }
    const t = cartTotals(lines);
    const id = newId("ord");
    const number = `KO-${String(nextCounter("order")).padStart(6, "0")}`;
    const now = clock.iso();
    insert("orders", {
      id, number, user_id: userId, status: "pending", subtotal: t.subtotal - t.tax, tax: t.tax, shipping: t.shipping, total: t.total,
      currency: "INR", address: JSON.stringify(t.needsShipping ? address : {}), notes: "", stock_reserved: 1, created_at: now, updated_at: now,
    });
    for (const l of lines) {
      insert("order_items", { id: newId("oit"), order_id: id, product_id: l.product.id, variant_id: l.variant.id, name: `${l.product.name}${l.variant.name !== "Standard" ? ` — ${l.variant.name}` : ""}`, sku: l.variant.sku, qty: l.qty, unit_price: l.variant.price, tax_rate_bps: l.product.tax_rate_bps, partner_id: l.product.partner_id });
      if (l.variant.stock !== null) {
        run("UPDATE product_variants SET stock = stock - ? WHERE id = ?", l.qty, l.variant.id);
        insert("inventory_movements", { id: newId("inm"), variant_id: l.variant.id, delta: -l.qty, reason: "reserve", ref: number, created_at: now });
      }
    }
    return getOrder(id)!;
  });
}

export function markOrderPaid(orderId: string, paymentId: string): OrderItemRow[] {
  const o = getOrder(orderId)!;
  const items = orderItems(orderId);
  const digitalOnly = items.every((i) => getProduct(i.product_id)?.type !== "physical");
  update("orders", orderId, { status: digitalOnly ? "fulfilled" : "paid", paid_at: clock.iso(), updated_at: clock.iso() });
  run("DELETE FROM cart_items WHERE user_id = ?", o.user_id);
  notify(o.user_id, { type: "order", title: `Order ${o.number} confirmed`, body: digitalOnly ? "Your digital items are ready in Orders." : "We'll let you know when it ships.", link: `/orders/${orderId}` });
  audit(null, "order.paid", { type: "order", id: orderId }, { meta: { paymentId } });
  return items;
}

function restoreStock(orderId: string, reason: string) {
  const o = getOrder(orderId)!;
  for (const i of orderItems(orderId)) {
    const v = getVariant(i.variant_id);
    if (v && v.stock !== null) {
      run("UPDATE product_variants SET stock = stock + ? WHERE id = ?", i.qty, v.id);
      insert("inventory_movements", { id: newId("inm"), variant_id: v.id, delta: i.qty, reason, ref: o.number, created_at: clock.iso() });
    }
  }
  update("orders", orderId, { stock_reserved: 0 });
}

export function releaseOrderStock(orderId: string, reason: string) {
  const o = getOrder(orderId);
  if (!o || o.status !== "pending" || !o.stock_reserved) return;
  restoreStock(orderId, reason);
  update("orders", orderId, { status: "canceled", updated_at: clock.iso() });
}

/** Full refund: return unshipped stock to inventory. */
export function restockOrder(orderId: string) {
  const o = getOrder(orderId);
  if (!o) return;
  if (o.stock_reserved && !["shipped", "delivered"].includes(o.status)) restoreStock(orderId, "refund_return");
  update("orders", orderId, { status: "refunded", updated_at: clock.iso() });
}

export function adjustStock(variantId: string, delta: number, reason: string, actorId: string) {
  tx(() => {
    run("UPDATE product_variants SET stock = COALESCE(stock, 0) + ? WHERE id = ?", delta, variantId);
    insert("inventory_movements", { id: newId("inm"), variant_id: variantId, delta, reason, actor_id: actorId, created_at: clock.iso() });
    audit(actorId, "inventory.adjusted", { type: "variant", id: variantId }, { meta: { delta, reason } });
  });
}

export function setOrderStatus(orderId: string, status: string, actorId: string, shipment?: { carrier: string; tracking: string }) {
  const o = getOrder(orderId)!;
  if (!ORDER_FLOW[o.status]?.includes(status)) throw new Error(`Cannot move an order from ${o.status} to ${status}.`);
  tx(() => {
    update("orders", orderId, { status, updated_at: clock.iso() });
    if (status === "shipped" && shipment) insert("shipments", { id: newId("shp"), order_id: orderId, carrier: shipment.carrier, tracking: shipment.tracking, status: "shipped", created_at: clock.iso(), updated_at: clock.iso() });
    if (status === "canceled" && o.stock_reserved) restoreStock(orderId, "cancel");
    audit(actorId, `order.${status}`, { type: "order", id: orderId }, { before: { status: o.status }, after: { status, ...shipment } });
  });
  const label = status === "shipped" ? `Order ${o.number} has shipped` : `Order ${o.number} is ${status}`;
  notify(o.user_id, { type: "order", title: label, body: shipment ? `${shipment.carrier} · ${shipment.tracking}` : "", link: `/orders/${orderId}` });
}

export const ordersFor = (userId: string) => all<OrderRow>("SELECT * FROM orders WHERE user_id = ? AND status != 'pending' ORDER BY created_at DESC", userId);
