/* KUHU ERP shell behaviour. Pages work without it; this adds navigation comfort. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const root = document.documentElement;
  const csrf = () => $('meta[name="csrf-token"]')?.content || "";
  const setCookie = (k, v) => { document.cookie = `${k}=${v}; Path=/; Max-Age=31536000; SameSite=Lax`; };

  function toast(message) {
    let box = $(".toast-container");
    if (!box) { box = document.createElement("div"); box.className = "toast-container"; box.setAttribute("aria-live", "polite"); document.body.append(box); }
    const el = document.createElement("div");
    el.className = "toast"; el.setAttribute("role", "status"); el.textContent = message;
    box.append(el);
    setTimeout(() => { el.style.transition = "opacity .3s ease"; el.style.opacity = "0"; setTimeout(() => el.remove(), 300); }, 3800);
  }
  window.KUHU = { toast, csrf };

  // Sidebar: collapse on desktop, drawer on small screens.
  const mobile = () => matchMedia("(max-width: 960px)").matches;
  $("[data-sidebar-toggle]")?.addEventListener("click", () => {
    if (mobile()) { root.classList.toggle("erp-nav-open"); return; }
    const collapsed = root.classList.toggle("erp-collapsed");
    setCookie("kuhu_erp_nav", collapsed ? "collapsed" : "open");
  });
  $("[data-sidebar-close]")?.addEventListener("click", () => root.classList.remove("erp-nav-open"));

  // Theme toggle (remembered server-side via cookie so pages render in the right theme).
  $("[data-theme-toggle]")?.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    setCookie("kuhu_erp_theme", next);
  });

  // "/" focuses search; Escape closes menus and the drawer.
  document.addEventListener("keydown", (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "") || document.activeElement?.isContentEditable;
    if (e.key === "/" && !typing) { const s = $("[data-search]"); if (s) { e.preventDefault(); s.focus(); s.select(); } }
    if (e.key === "Escape") { $$("details.erp-user[open]").forEach((d) => d.removeAttribute("open")); root.classList.remove("erp-nav-open"); }
  });
  document.addEventListener("click", (e) => { $$("details.erp-user[open]").forEach((d) => { if (!d.contains(e.target)) d.removeAttribute("open"); }); });

  // Confirmations on destructive forms or buttons.
  document.addEventListener("submit", (e) => {
    const msg = e.submitter?.dataset.confirm || e.target.dataset.confirm;
    if (msg && !confirm(msg)) e.preventDefault();
  });

  // Copy & print helpers.
  document.addEventListener("click", async (e) => {
    const c = e.target.closest("[data-copy]");
    if (c) { try { await navigator.clipboard.writeText(c.textContent.trim()); toast("Copied to clipboard."); } catch { /* blocked */ } }
    if (e.target.closest("[data-print]")) print();
  });

  // KPI count-up (subtle).
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
    $$("[data-count]").forEach((el) => {
      const target = Number(el.dataset.count); if (!target) return;
      const start = performance.now();
      const step = (t) => { const p = Math.min(1, (t - start) / 700); el.textContent = String(Math.round(target * (1 - Math.pow(1 - p, 3)))); if (p < 1) requestAnimationFrame(step); };
      el.textContent = "0"; requestAnimationFrame(step);
    });
  }

  // Auto-dismiss inline success alerts.
  $$(".erp-alert-success").forEach((a) => setTimeout(() => { a.style.transition = "opacity .4s ease"; a.style.opacity = "0"; setTimeout(() => a.remove(), 400); }, 6000));
})();
