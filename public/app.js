/* KUHU progressive enhancements. Every page works without this file. */
(() => {
  "use strict";
  const root = document.documentElement;
  root.classList.add("js");
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const fine = matchMedia("(pointer: fine)").matches;
  const csrf = () => $('meta[name="csrf-token"]')?.content || "";
  const body = document.body;
  const special = body.classList.contains("gateway-page") || body.classList.contains("invoice-page");
  const isPublic = body.classList.contains("public");
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function toast(message) {
    let box = $(".toast-container");
    if (!box) { box = document.createElement("div"); box.className = "toast-container"; box.setAttribute("aria-live", "polite"); body.append(box); }
    const el = document.createElement("div");
    el.className = "toast"; el.setAttribute("role", "status"); el.textContent = message;
    box.append(el);
    setTimeout(() => { el.style.transition = "opacity .45s ease, transform .45s ease"; el.style.opacity = "0"; el.style.transform = "translateY(8px)"; setTimeout(() => el.remove(), 450); }, 4200);
  }
  window.KUHU = { toast, csrf };

  // ---------- first-visit veil ----------
  if (!reduced && !special) {
    try {
      if (!sessionStorage.getItem("kuhu_veil")) {
        sessionStorage.setItem("kuhu_veil", "1");
        const veil = document.createElement("div");
        veil.className = "page-veil"; veil.setAttribute("aria-hidden", "true");
        veil.innerHTML = '<img src="/static/images/logo.png" alt="">';
        body.append(veil);
        setTimeout(() => veil.remove(), 1500);
      }
    } catch { /* storage blocked */ }
  }

  // ---------- the moonlight glow: the one cursor effect ----------
  // Spring-follows the pointer, stretches along its motion, and swells over anything interactive.
  // Its outline is imperfect and slowly morphing (see motion.css). On touch screens it drifts on its own.
  const glow = $("#glow");
  if (glow && !reduced && !special) {
    let x = innerWidth / 2, y = innerHeight * 0.35, tx = x, ty = y, vx = 0, vy = 0, last = performance.now(), idle = true;
    const onMove = (cx, cy) => { tx = cx; ty = cy; idle = false; };
    addEventListener("pointermove", (e) => onMove(e.clientX, e.clientY), { passive: true });
    addEventListener("touchmove", (e) => { const t = e.touches[0]; if (t) onMove(t.clientX, t.clientY); }, { passive: true });
    document.addEventListener("pointerover", (e) => glow.classList.toggle("is-hover", Boolean(e.target.closest?.("a, button, summary, label, input, select, textarea, .card, [role=button]"))));
    addEventListener("pointerdown", () => glow.classList.add("is-down"));
    addEventListener("pointerup", () => glow.classList.remove("is-down"));
    const tick = (now) => {
      const dt = Math.min(48, now - last) / 16.67; last = now;
      if (idle || !fine) { // ambient drift when the pointer is still or on touch devices
        const t = now / 1000;
        tx = innerWidth * (0.5 + 0.28 * Math.sin(t * 0.13)); ty = innerHeight * (0.42 + 0.18 * Math.cos(t * 0.11));
      }
      vx = (vx + (tx - x) * 0.045 * dt) * Math.pow(0.82, dt);
      vy = (vy + (ty - y) * 0.045 * dt) * Math.pow(0.82, dt);
      x += vx * dt; y += vy * dt;
      const speed = Math.hypot(vx, vy);
      const stretch = clamp(speed / 160, 0, 0.18);
      const angle = Math.atan2(vy, vx) * 57.2958;
      glow.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${angle}deg) scale(${1 + stretch}, ${1 - stretch * 0.7}) rotate(${-angle}deg)`;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    let idleTimer;
    addEventListener("pointermove", () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => { idle = true; }, 9000); }, { passive: true });
  }

  // ---------- mobile nav ----------
  const btn = $(".menu-button"), nav = $(".nav-links");
  if (btn && nav) {
    btn.addEventListener("click", () => { const open = btn.getAttribute("aria-expanded") === "true"; btn.setAttribute("aria-expanded", String(!open)); nav.classList.toggle("open", !open); });
    nav.addEventListener("click", (e) => { if (e.target.closest("a")) { btn.setAttribute("aria-expanded", "false"); nav.classList.remove("open"); } });
  }

  // ---------- headline split: word-by-word rise ----------
  if (!reduced) {
    $$(".hero h1, .page-title, .page-head h1, .article-title").forEach((h) => {
      if (h.dataset.split) return;
      h.dataset.split = "1";
      let i = 0;
      const walk = (node) => {
        [...node.childNodes].forEach((n) => {
          if (n.nodeType === 3) {
            const frag = document.createDocumentFragment();
            n.textContent.split(/(\s+)/).forEach((w) => {
              if (!w) return;
              if (/^\s+$/.test(w)) { frag.append(document.createTextNode(w)); return; }
              const outer = document.createElement("span"); outer.className = "word";
              const inner = document.createElement("span"); inner.className = "word-inner"; inner.style.setProperty("--i", String(i++)); inner.textContent = w;
              outer.append(inner); frag.append(outer);
            });
            n.replaceWith(frag);
          } else if (n.nodeType === 1 && n.tagName !== "BR") walk(n);
        });
      };
      walk(h);
      h.classList.add("split-ready");
    });
  }

  // ---------- reveal on scroll (staggered) ----------
  const revealables = $$("[data-reveal], .section-title, footer");
  if ("IntersectionObserver" in window && !reduced) {
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const el = en.target;
      const siblings = el.parentElement ? [...el.parentElement.children].filter((c) => c.hasAttribute("data-reveal")) : [];
      el.style.transitionDelay = `${clamp(siblings.indexOf(el), 0, 8) * 90}ms`;
      el.classList.add("is-visible"); io.unobserve(el);
    }), { rootMargin: "0px 0px -60px 0px", threshold: 0.06 });
    revealables.forEach((el) => io.observe(el));
  } else { root.classList.add("no-io"); revealables.forEach((el) => el.classList.add("is-visible")); }
  setTimeout(() => revealables.forEach((el) => el.classList.add("is-visible")), 3000); // safety net

  // ---------- count-up ----------
  if (!reduced && "IntersectionObserver" in window) {
    const counter = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const el = en.target; counter.unobserve(el);
      const target = Number(el.dataset.count);
      const start = performance.now();
      const step = (t) => { const p = Math.min(1, (t - start) / 1200); el.textContent = String(Math.round(target * (1 - Math.pow(1 - p, 4)))); if (p < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    }));
    $$("[data-count]").forEach((el) => { if (Number(el.dataset.count)) { el.textContent = "0"; counter.observe(el); } });
  }

  // ---------- scroll choreography: smart header, hero depth, card parallax ----------
  if (!special) {
    const hero = $(".public .hero");
    const symbols = reduced ? [] : $$(".card-visual:not(.has-image) .card-symbol");
    let lastY = scrollY, ticking = false;

    const frame = (now) => {
      ticking = false;
      const y = scrollY;
      const dy = y - lastY; lastY = y;
      if (isPublic) {
        body.classList.toggle("is-scrolled", y > 24);
        const menuOpen = nav?.classList.contains("open");
        if (!menuOpen) body.classList.toggle("header-hidden", y > 320 && dy > 2 ? true : dy < -2 || y < 320 ? false : body.classList.contains("header-hidden"));
      }
      if (reduced) return;
      if (hero && y < innerHeight * 1.3) {
        const p = y / innerHeight;
        hero.style.transform = `translateY(${y * 0.28}px) scale(${1 - p * 0.04})`;
        hero.style.opacity = String(clamp(1 - p * 1.15, 0.05, 1));
        hero.style.filter = p > 0.05 ? `blur(${clamp(p * 4, 0, 4)}px)` : "";
      }
      for (const s of symbols) {
        const r = s.getBoundingClientRect();
        if (r.bottom < -100 || r.top > innerHeight + 100) continue;
        s.style.setProperty("--py", `${((r.top + r.height / 2) / innerHeight - 0.5) * -22}px`);
      }
      void now;
    };
    const onScroll = () => { if (!ticking) { ticking = true; requestAnimationFrame(frame); } };
    addEventListener("scroll", onScroll, { passive: true });
    frame(performance.now());

  }

  // ---------- card tilt + sheen, magnetic buttons with ink origin ----------
  if (fine && !reduced) {
    document.addEventListener("pointermove", (e) => {
      const card = e.target.closest(".card, .person-card, .stat");
      if (card) {
        const r = card.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
        card.style.setProperty("--sx", `${px * 100}%`); card.style.setProperty("--sy", `${py * 100}%`);
        if (card.classList.contains("card")) { card.classList.add("tilting"); card.style.transform = `perspective(1000px) rotateX(${(0.5 - py) * 5}deg) rotateY(${(px - 0.5) * 6}deg) translateY(-6px)`; }
      }
      const b = e.target.closest(".btn, .btn-glow");
      if (b && !b.closest(".data-table")) {
        const r = b.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
        b.style.setProperty("--mx", `${(px - 0.5) * 8}px`); b.style.setProperty("--my", `${(py - 0.5) * 6}px`);
        b.style.setProperty("--bx", `${px * 100}%`); b.style.setProperty("--by", `${py * 100}%`);
      }
    }, { passive: true });
    document.addEventListener("pointerout", (e) => {
      const card = e.target.closest(".card");
      if (card && !card.contains(e.relatedTarget)) { card.classList.remove("tilting"); card.style.transform = ""; }
      const b = e.target.closest(".btn, .btn-glow");
      if (b && !b.contains(e.relatedTarget)) { b.style.setProperty("--mx", "0px"); b.style.setProperty("--my", "0px"); }
    });
  }

  // ---------- soft page transitions (fallback where View Transitions are unsupported) ----------
  if (!reduced && !("startViewTransition" in document) && !special) {
    document.addEventListener("click", (e) => {
      const a = e.target.closest("a[href]");
      if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target || a.hasAttribute("download")) return;
      const url = new URL(a.href, location.href);
      if (url.origin !== location.origin || url.pathname.startsWith("/media/") || url.pathname.endsWith(".csv") || (url.pathname === location.pathname && url.hash)) return;
      e.preventDefault();
      root.classList.add("is-leaving");
      setTimeout(() => { location.href = url.href; }, 260);
    });
    addEventListener("pageshow", () => root.classList.remove("is-leaving"));
  }

  // ---------- flash → toast ----------
  const flash = body.dataset.flash;
  if (flash) try { toast(JSON.parse(flash).message); } catch { /* ignore */ }

  // ---------- confirmations ----------
  document.addEventListener("submit", (e) => {
    const msg = e.submitter?.dataset.confirm || e.target.dataset.confirm;
    if (msg && !confirm(msg)) e.preventDefault();
  });

  // ---------- copy & print ----------
  document.addEventListener("click", async (e) => {
    const c = e.target.closest("[data-copy]");
    if (c) { try { await navigator.clipboard.writeText(c.textContent.trim()); toast("Copied."); } catch { /* blocked */ } }
    if (e.target.closest("[data-print]")) print();
  });

  // ---------- membership interval toggle ----------
  const toggle = $("[data-interval-toggle]");
  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener("click", (e) => {
      const b = e.target.closest("[data-interval]"); if (!b) return;
      const iv = b.dataset.interval;
      $$("[data-interval]", toggle).forEach((x) => { x.classList.toggle("active", x === b); x.setAttribute("aria-pressed", String(x === b)); });
      $$(".price-amount, .price-period").forEach((el) => { el.animate?.([{ opacity: 0, transform: "translateY(8px)", filter: "blur(3px)" }, { opacity: 1, transform: "none", filter: "none" }], { duration: 480, easing: "cubic-bezier(.22,.8,.2,1)" }); el.textContent = el.dataset[iv === "year" ? "annual" : "monthly"]; });
      $$("[data-plan-link]").forEach((a) => { a.href = `${a.dataset.base}?interval=${iv}`; });
    });
  }

  // ---------- newsletter without leaving the page ----------
  $$("[data-newsletter-form]").forEach((form) => form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const res = await fetch(form.action, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(new FormData(form)) });
    if (res.ok) { form.reset(); toast("You're on the KUHU journal list."); } else toast("Please check your email address.");
  }));

  // ---------- profile photo preview ----------
  $$("[data-photo-input]").forEach((input) => input.addEventListener("change", () => {
    const f = input.files[0], img = $(input.dataset.photoInput);
    if (f && img) { img.src = URL.createObjectURL(f); img.hidden = false; }
  }));

  // ---------- checkout status polling ----------
  const status = $("[data-checkout-status]");
  if (status && status.dataset.status === "open") {
    let tries = 0;
    const poll = async () => {
      tries++;
      const r = await fetch(`/api/checkout/${status.dataset.checkoutStatus}`, { headers: { accept: "application/json" } }).catch(() => null);
      const d = r && r.ok ? await r.json() : null;
      if (d && d.status !== "open") return location.reload();
      if (tries < 40) setTimeout(poll, 1500);
    };
    setTimeout(poll, 1000);
  }

  // ---------- live notification badge ----------
  addEventListener("kuhu:notification", (e) => {
    const badge = $("[data-unread]"); if (badge) { badge.hidden = false; badge.textContent = e.detail.unread; badge.animate?.([{ transform: "scale(1.5)" }, { transform: "scale(1)" }], { duration: 400 }); }
    toast(e.detail.title);
  });
})();
