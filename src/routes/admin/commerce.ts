import { all, insert, one, parseJson, tx, update } from "../../db/index.ts";
import { clock } from "../../lib/clock.ts";
import { fmtDateTime, money, parseMoney, slugify } from "../../lib/format.ts";
import { HttpError, type Context, type Router } from "../../lib/http.ts";
import { html } from "../../lib/html.ts";
import { newId } from "../../lib/security.ts";
import { audit } from "../../domain/audit.ts";
import { adjustStock, getOrder, getProduct, orderItems, ORDER_FLOW, productVariants, setOrderStatus, type OrderRow, type ProductRow } from "../../domain/commerce.ts";
import { mediaField } from "../../views/media.ts";
import { checkbox, csrf, field, pill, postButton, statusPill, table, tabs } from "../../views/ui.ts";
import { requireCap } from "../guards.ts";
import { adminView, attempt } from "./kit.ts";

const isVendorOnly = (ctx: Context) => !ctx.user!.caps.has("commerce.write") && ctx.user!.caps.has("partner.own");
function canManage(ctx: Context, p: ProductRow | undefined) {
  if (!p) return false;
  return ctx.user!.caps.has("commerce.write") || (ctx.user!.caps.has("partner.own") && p.partner_id === ctx.user!.id);
}
const comTabs = (active: string) => tabs([
  { href: "/admin/commerce", label: "Products", active: active === "products" },
  { href: "/admin/commerce/orders", label: "Orders", active: active === "orders" },
]);

export function registerAdminCommerce(r: Router) {
  r.get("/admin/commerce", requireCap("commerce.write", "partner.own", "orders.fulfill"), (ctx) => {
    const vendor = isVendorOnly(ctx);
    const rows = all<ProductRow & { stock: number | null; variants: number; partner: string | null }>(
      `SELECT p.*, (SELECT SUM(stock) FROM product_variants v WHERE v.product_id = p.id) AS stock, (SELECT COUNT(*) FROM product_variants v WHERE v.product_id = p.id) AS variants, pr.display_name AS partner
         FROM products p LEFT JOIN user_profiles pr ON pr.user_id = p.partner_id ${vendor ? "WHERE p.partner_id = ?" : ""} ORDER BY p.status, p.name`, ...(vendor ? [ctx.user!.id] : []),
    );
    adminView(ctx, "commerce", vendor ? "Your products" : "Commerce", html`${comTabs("products")}
${table(["Product", "Type", "Variants", "Stock", "Visibility", "Status", ""], rows.map((p) => [html`<strong>${p.symbol} ${p.name}</strong><span class="hint">${p.category}${p.partner ? ` · ${p.partner}` : ""}</span>`, p.type, p.variants, p.stock ?? "∞",
      p.members_only ? pill("Members", "info") : "Public", statusPill(p.status), canManage(ctx, p) ? html`<a class="btn small" href="/admin/commerce/products/${p.id}">Manage</a>` : ""]), { empty: "No products." })}`,
    { sub: vendor ? "Partner view: you can manage your own products and fulfil their orders." : "Physical, digital, services, experiences, bundles and members-only offers.", actions: ctx.user!.caps.has("commerce.write") || vendor ? html`<a class="btn small primary" href="/admin/commerce/products/new">New product</a>` : null });
  });

  r.get("/admin/commerce/orders", requireCap("commerce.write", "orders.fulfill", "partner.own"), (ctx) => {
    const status = ctx.query.get("status") ?? "";
    const vendor = isVendorOnly(ctx);
    const rows = all<OrderRow & { display_name: string }>(
      `SELECT o.*, p.display_name FROM orders o JOIN user_profiles p ON p.user_id = o.user_id WHERE o.status != 'pending' ${status ? "AND o.status = ?" : ""}
        ${vendor ? "AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.partner_id = ?)" : ""} ORDER BY o.created_at DESC LIMIT 200`,
      ...(status ? [status] : []), ...(vendor ? [ctx.user!.id] : []),
    );
    adminView(ctx, "commerce", "Orders", html`${comTabs("orders")}
<div class="filter-row spaced">${["", "paid", "fulfilled", "shipped", "delivered", "canceled", "refunded"].map((s) => html`<a class="filter-chip ${status === s ? "active" : ""}" href="/admin/commerce/orders${s ? `?status=${s}` : ""}">${s || "All"}</a>`)}</div>
${table(["Order", "Member", "Placed", "Total", "Status", ""], rows.map((o) => [o.number, o.display_name, fmtDateTime(o.created_at), money(o.total), statusPill(o.status), html`<a class="btn small" href="/admin/commerce/orders/${o.id}">Open</a>`]), { empty: "No orders." })}`);
  });

  r.get("/admin/commerce/orders/:id", requireCap("commerce.write", "orders.fulfill", "partner.own"), (ctx) => {
    const o = getOrder(ctx.params.id);
    if (!o) throw new HttpError(404, "Order not found.");
    let items = orderItems(o.id);
    if (isVendorOnly(ctx)) { items = items.filter((i) => i.partner_id === ctx.user!.id); if (!items.length) throw new HttpError(403, "This order has none of your products."); }
    const addr = parseJson<Record<string, string>>(o.address, {});
    const payment = one<{ id: string }>("SELECT id FROM payments WHERE order_id = ?", o.id);
    const next = ORDER_FLOW[o.status] ?? [];
    const member = one<{ display_name: string; email: string }>("SELECT p.display_name, u.email FROM user_profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = ?", o.user_id)!;
    adminView(ctx, "commerce", `Order ${o.number}`, html`${comTabs("orders")}
<div class="split">
  <section class="panel">${table(["Item", "SKU", "Qty", "Price"], items.map((i) => [i.name, html`<code>${i.sku}</code>`, i.qty, money(i.unit_price * i.qty)]))}
    <div class="quote"><div class="quote-row"><span>GST</span><span>${money(o.tax)}</span></div><div class="quote-row"><span>Shipping</span><span>${money(o.shipping)}</span></div><div class="quote-row total"><span>Total</span><span>${money(o.total)}</span></div></div></section>
  <section class="panel"><ul class="detail-list"><li><span>Status</span>${statusPill(o.status)}</li><li><span>Member</span><a href="/admin/members/${o.user_id}">${member.display_name}</a> · ${member.email}</li><li><span>Paid</span>${fmtDateTime(o.paid_at)}</li>
    ${addr.line1 ? html`<li><span>Ship to</span>${addr.name}, ${addr.phone}<br>${addr.line1}, ${addr.city} ${addr.pin}</li>` : ""}</ul>
    ${next.length ? html`<form method="post" action="/admin/commerce/orders/${o.id}/status" class="form-grid">${csrf(ctx)}
      ${field({ label: "Move to", name: "status", type: "select", options: next.map((s) => [s, s] as [string, string]) })}${field({ label: "Carrier (when shipping)", name: "carrier" })}${field({ label: "Tracking number", name: "tracking" })}
      <div class="form-actions full"><button class="btn small primary" type="submit">Update order</button></div></form>` : ""}
    ${payment && (ctx.user!.caps.has("refunds.request") || ctx.user!.caps.has("finance.read")) ? html`<p class="hint">Refunds are handled in <a href="/admin/finance/payments/${payment.id}">Finance</a>.</p>` : ""}</section>
</div>`);
  });

  r.post("/admin/commerce/orders/:id/status", requireCap("commerce.write", "orders.fulfill", "partner.own"), (ctx) => attempt(ctx, `/admin/commerce/orders/${ctx.params.id}`, () => {
    if (isVendorOnly(ctx) && !orderItems(ctx.params.id).some((i) => i.partner_id === ctx.user!.id)) throw new Error("Not your order.");
    const status = ctx.str("status");
    setOrderStatus(ctx.params.id, status, ctx.user!.id, status === "shipped" ? { carrier: ctx.str("carrier", 60) || "Courier", tracking: ctx.str("tracking", 60) || "—" } : undefined);
    return "Order updated.";
  }));

  r.get("/admin/commerce/products/:id", requireCap("commerce.write", "partner.own"), (ctx) => {
    const p = ctx.params.id === "new" ? null : getProduct(ctx.params.id);
    if (p && !canManage(ctx, p)) throw new HttpError(403, "You can only manage your own products.");
    if (ctx.params.id !== "new" && !p) throw new HttpError(404, "Product not found.");
    const variants = p ? productVariants(p.id, false) : [];
    const moves = p ? all<{ delta: number; reason: string; ref: string | null; created_at: string; sku: string }>("SELECT m.delta, m.reason, m.ref, m.created_at, v.sku FROM inventory_movements m JOIN product_variants v ON v.id = m.variant_id WHERE v.product_id = ? ORDER BY m.created_at DESC LIMIT 40", p.id) : [];
    const partners = all<{ user_id: string; display_name: string }>("SELECT r.user_id, p.display_name FROM user_roles r JOIN user_profiles p ON p.user_id = r.user_id WHERE r.role_key = 'vendor'");
    adminView(ctx, "commerce", p ? p.name : "New product", html`${comTabs("products")}
<form class="form-shell wide" method="post" action="/admin/commerce/products/${p?.id ?? "new"}">${csrf(ctx)}<div class="form-grid">
  ${field({ label: "Name", name: "name", value: p?.name, required: true })}${field({ label: "Address (slug)", name: "slug", value: p?.slug })}
  ${field({ label: "Description", name: "description", type: "textarea", rows: 3, value: p?.description, full: true })}
  ${field({ label: "Type", name: "type", type: "select", value: p?.type ?? "physical", options: ["physical", "digital", "service", "experience", "bundle"] })}${field({ label: "Category / collection", name: "category", value: p?.category ?? "Objects" })}
  ${field({ label: "GST rate (%)", name: "tax_rate", type: "number", step: "0.01", value: p ? p.tax_rate_bps / 100 : 18 })}${field({ label: "Shipping fee (₹, physical)", name: "shipping_fee", value: p ? p.shipping_fee / 100 : 99 })}
  ${field({ label: "Symbol", name: "symbol", type: "select", value: p?.symbol ?? "◇", options: ["○", "◇", "△", "☾", "✧", "✦", "❦"] })}
  ${mediaField({ name: "image_media_id", label: "Product image", value: p?.image_media_id, folder: "Shop" })}
  ${isVendorOnly(ctx) ? "" : field({ label: "Partner (vendor)", name: "partner_id", type: "select", value: p?.partner_id ?? "", options: [["", "KUHU"], ...partners.map((x) => [x.user_id, x.display_name] as [string, string])] })}
  ${field({ label: "Status", name: "status", type: "select", value: p?.status ?? "draft", options: [["draft", "Draft"], ["active", "Active"], ["archived", "Archived"]] })}
</div>${checkbox("members_only", "Members-only (requires full marketplace access)", Boolean(p?.members_only))}
${p ? "" : html`<fieldset><legend>First variant</legend><div class="form-grid">${field({ label: "Option name", name: "v_name", value: "Standard" })}${field({ label: "Price (₹)", name: "v_price", required: true })}${field({ label: "Opening stock (blank = unlimited)", name: "v_stock", type: "number", min: 0 })}</div></fieldset>`}
<div class="form-actions"><button class="btn primary" type="submit">Save product</button></div></form>
${p ? html`<section class="panel"><h2>Variants & stock</h2>${table(["SKU", "Option", "Price", "Stock", "Active", "Adjust stock"], variants.map((v) => [html`<code>${v.sku}</code>`, v.name, money(v.price), v.stock ?? "∞", v.active ? "Yes" : "No",
      html`<form method="post" action="/admin/commerce/variants/${v.id}/stock" class="inline-grid">${csrf(ctx)}<label class="sr-only" for="d-${v.id}">Change</label><input id="d-${v.id}" class="input qty" type="number" name="delta" placeholder="+10 / −2" required><select name="reason" aria-label="Reason"><option value="restock">Restock</option><option value="adjust">Count correction</option><option value="damaged">Damaged</option></select><button class="btn small" type="submit">Apply</button></form>
      ${postButton(ctx, `/admin/commerce/variants/${v.id}/toggle`, v.active ? "Disable" : "Enable", { className: "link-button" })}`]))}
  <form class="form-grid spaced" method="post" action="/admin/commerce/products/${p.id}/variants">${csrf(ctx)}${field({ label: "New option", name: "name", required: true })}${field({ label: "Price (₹)", name: "price", required: true })}${field({ label: "Stock (blank = unlimited)", name: "stock", type: "number", min: 0 })}<div class="form-actions"><button class="btn small" type="submit">Add variant</button></div></form></section>
<section class="panel"><h2>Stock movements</h2>${table(["When", "SKU", "Change", "Reason", "Reference"], moves.map((m) => [fmtDateTime(m.created_at), m.sku, m.delta > 0 ? `+${m.delta}` : m.delta, m.reason, m.ref ?? ""]))}</section>` : ""}`);
  });

  r.post("/admin/commerce/products/:id", requireCap("commerce.write", "partner.own"), (ctx) => attempt(ctx, `/admin/commerce/products/${ctx.params.id}`, () => {
    const existing = ctx.params.id === "new" ? undefined : getProduct(ctx.params.id);
    if (existing && !canManage(ctx, existing)) throw new Error("You can only manage your own products.");
    const name = ctx.str("name", 120);
    if (!name) throw new Error("A name is required.");
    const slug = slugify(ctx.str("slug", 80) || name);
    const clash = one<{ id: string }>("SELECT id FROM products WHERE slug = ?", slug);
    if (clash && clash.id !== ctx.params.id) throw new Error("Another product uses that address.");
    const fields = {
      name, slug, description: ctx.str("description", 3000), type: ["physical", "digital", "service", "experience", "bundle"].includes(ctx.str("type")) ? ctx.str("type") : "physical",
      category: ctx.str("category", 60) || "General", tax_rate_bps: Math.round(Number(ctx.str("tax_rate") || 18) * 100), shipping_fee: parseMoney(ctx.str("shipping_fee")),
      symbol: ctx.str("symbol", 4) || "◇", image_media_id: ctx.str("image_media_id", 60) || null, members_only: ctx.bool("members_only") ? 1 : 0, status: ["draft", "active", "archived"].includes(ctx.str("status")) ? ctx.str("status") : "draft",
      partner_id: isVendorOnly(ctx) ? ctx.user!.id : ctx.str("partner_id", 60) || null, updated_at: clock.iso(),
    };
    let id = ctx.params.id;
    tx(() => {
      if (id === "new") {
        id = newId("prd");
        insert("products", { id, ...fields, created_at: clock.iso() });
        const price = parseMoney(ctx.str("v_price"));
        if (price <= 0) throw new Error("Set a price for the first variant.");
        const vid = newId("var");
        const stock = ctx.intOrNull("v_stock");
        insert("product_variants", { id: vid, product_id: id, sku: `${slug.toUpperCase().slice(0, 10)}-1`, name: ctx.str("v_name", 60) || "Standard", price, stock, active: 1, created_at: clock.iso() });
        if (stock) insert("inventory_movements", { id: newId("inm"), variant_id: vid, delta: stock, reason: "restock", ref: "opening", actor_id: ctx.user!.id, created_at: clock.iso() });
      } else update("products", id, fields);
      audit(ctx.user!.id, ctx.params.id === "new" ? "product.created" : "product.updated", { type: "product", id }, { after: fields });
    });
    ctx.setFlash("Product saved.");
    ctx.redirect(`/admin/commerce/products/${id}`);
  }));

  r.post("/admin/commerce/products/:id/variants", requireCap("commerce.write", "partner.own"), (ctx) => attempt(ctx, `/admin/commerce/products/${ctx.params.id}`, () => {
    const p = getProduct(ctx.params.id);
    if (!canManage(ctx, p)) throw new Error("Not permitted.");
    const price = parseMoney(ctx.str("price"));
    if (price <= 0) throw new Error("Set a price.");
    const n = productVariants(p!.id, false).length + 1;
    const vid = newId("var");
    const stock = ctx.intOrNull("stock");
    insert("product_variants", { id: vid, product_id: p!.id, sku: `${p!.slug.toUpperCase().slice(0, 10)}-${n}`, name: ctx.str("name", 60), price, stock, active: 1, created_at: clock.iso() });
    if (stock) insert("inventory_movements", { id: newId("inm"), variant_id: vid, delta: stock, reason: "restock", ref: "opening", actor_id: ctx.user!.id, created_at: clock.iso() });
    audit(ctx.user!.id, "variant.created", { type: "variant", id: vid });
    return "Variant added.";
  }));

  const variantProduct = (ctx: Context) => {
    const v = one<{ product_id: string }>("SELECT product_id FROM product_variants WHERE id = ?", ctx.params.id);
    const p = v ? getProduct(v.product_id) : undefined;
    if (!canManage(ctx, p)) throw new Error("Not permitted.");
    return p!;
  };
  r.post("/admin/commerce/variants/:id/stock", requireCap("commerce.write", "partner.own"), (ctx) => {
    let back = "/admin/commerce";
    attempt(ctx, back, () => {
      const p = variantProduct(ctx);
      back = `/admin/commerce/products/${p.id}`;
      const delta = ctx.int("delta");
      if (!delta) throw new Error("Enter a stock change.");
      adjustStock(ctx.params.id, delta, ctx.str("reason", 30) || "adjust", ctx.user!.id);
      ctx.setFlash("Stock updated.");
      ctx.redirect(back);
    });
  });
  r.post("/admin/commerce/variants/:id/toggle", requireCap("commerce.write", "partner.own"), (ctx) => attempt(ctx, "/admin/commerce", () => {
    const p = variantProduct(ctx);
    update("product_variants", ctx.params.id, { active: one<{ active: number }>("SELECT active FROM product_variants WHERE id = ?", ctx.params.id)!.active ? 0 : 1 });
    audit(ctx.user!.id, "variant.toggled", { type: "variant", id: ctx.params.id });
    ctx.redirect(`/admin/commerce/products/${p.id}`);
  }));
}
