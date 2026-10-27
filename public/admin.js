/* KUHU command center enhancements. */
(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const toast = (m) => window.KUHU?.toast(m);
  const csrf = () => window.KUHU?.csrf() || $('meta[name="csrf-token"]')?.content || "";
  // When the ERP is served under a path (e.g. /erp on a single-address host), API calls carry that prefix.
  const base = $('meta[name="app-base"]')?.content || "";
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  async function uploadImage(file, folder) {
    if (file.size > 5 * 1024 * 1024) throw new Error("Images are limited to 5 MB.");
    const fd = new FormData();
    fd.append("_csrf", csrf()); fd.append("folder", folder || "Library"); fd.append("file", file, file.name);
    const res = await fetch(`${base}/admin/api/media`, { method: "POST", body: fd, headers: { accept: "application/json", "x-csrf-token": csrf() } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || "Upload failed.");
    return data.item;
  }

  // ---------------- media field: gallery or file ----------------
  function setMedia(fieldEl, item) {
    const input = $("[data-media-input]", fieldEl), thumb = $("[data-media-thumb]", fieldEl), status = $("[data-media-status]", fieldEl), clear = $("[data-media-clear]", fieldEl);
    input.value = item ? item.id : "";
    thumb.replaceChildren(item ? Object.assign(document.createElement("img"), { src: item.url, alt: item.alt || "" }) : el("span", null, "◇"));
    thumb.classList.toggle("has-image", Boolean(item));
    thumb.classList.remove("pulse"); void thumb.offsetWidth; thumb.classList.add("pulse");
    status.textContent = item ? item.name : "No image selected";
    clear.hidden = !item;
  }

  let modal;
  function openGallery(fieldEl) {
    modal?.remove();
    const folder = fieldEl.dataset.folder || "";
    modal = el("div", "dialog-backdrop media-modal");
    modal.innerHTML = `<div class="dialog wide" role="dialog" aria-modal="true" aria-labelledby="mm-title">
      <div class="dialog-head"><h2 id="mm-title">Media gallery</h2><button class="dialog-close" type="button" aria-label="Close">×</button></div>
      <div class="mm-toolbar"><input class="input" type="search" placeholder="Search images" aria-label="Search images" data-mm-q><div class="filter-row" data-mm-folders></div></div>
      <label class="mm-drop" data-mm-drop><input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-mm-file><span>◇</span><strong>Drop images to upload</strong><em>or click to choose files · up to 5 MB</em></label>
      <div class="mm-grid" data-mm-grid><p class="hint">Loading…</p></div></div>`;
    document.body.append(modal);
    const close = () => { modal.classList.add("closing"); setTimeout(() => modal?.remove(), 220); document.removeEventListener("keydown", esc); };
    const esc = (e) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", esc);
    $(".dialog-close", modal).addEventListener("click", close);
    modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
    let current = folder, q = "", timer;
    const grid = $("[data-mm-grid]", modal);
    const load = async () => {
      const res = await fetch(`${base}/admin/api/media?folder=${encodeURIComponent(current)}&q=${encodeURIComponent(q)}`, { headers: { accept: "application/json" } });
      const data = await res.json();
      const chips = $("[data-mm-folders]", modal);
      chips.replaceChildren(...["", ...data.folders].map((f) => { const b = el("button", `filter-chip${f === current ? " active" : ""}`, f || "All"); b.type = "button"; b.addEventListener("click", () => { current = f; load(); }); return b; }));
      grid.replaceChildren(...(data.items.length ? data.items.map((it, i) => {
        const b = el("button", "mm-item"); b.type = "button"; b.style.animationDelay = `${Math.min(i, 20) * 25}ms`;
        const img = Object.assign(document.createElement("img"), { src: it.url, alt: it.alt || "", loading: "lazy" });
        b.append(img, el("span", null, it.name));
        b.addEventListener("click", () => { setMedia(fieldEl, it); close(); toast("Image selected."); });
        return b;
      }) : [el("p", "hint", "No images here yet — upload one above.")]));
    };
    $("[data-mm-q]", modal).addEventListener("input", (e) => { clearTimeout(timer); timer = setTimeout(() => { q = e.target.value; load(); }, 250); });
    const drop = $("[data-mm-drop]", modal), fileInput = $("[data-mm-file]", modal);
    const handleFiles = async (files) => {
      drop.classList.add("busy");
      let last;
      for (const f of files) { try { last = await uploadImage(f, current || folder); } catch (err) { toast(err.message); } }
      drop.classList.remove("busy");
      if (last) { toast("Uploaded."); if (files.length === 1) { setMedia(fieldEl, last); close(); return; } load(); }
    };
    fileInput.addEventListener("change", () => handleFiles([...fileInput.files]));
    ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
    ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
    drop.addEventListener("drop", (e) => handleFiles([...e.dataTransfer.files]));
    load();
    setTimeout(() => $("[data-mm-q]", modal)?.focus(), 50);
  }

  $$("[data-media-field]").forEach((f) => {
    $("[data-media-open]", f)?.addEventListener("click", () => openGallery(f));
    $("[data-media-clear]", f)?.addEventListener("click", () => setMedia(f, null));
    const up = $("[data-media-upload]", f);
    up?.addEventListener("change", async () => {
      const file = up.files[0]; if (!file) return;
      const status = $("[data-media-status]", f);
      status.textContent = "Uploading…"; f.classList.add("uploading");
      try { setMedia(f, await uploadImage(file, f.dataset.folder)); toast("Image uploaded."); }
      catch (err) { status.textContent = err.message; toast(err.message); }
      finally { f.classList.remove("uploading"); up.value = ""; }
    });
    const thumb = $("[data-media-thumb]", f);
    ["dragenter", "dragover"].forEach((t) => thumb.addEventListener(t, (e) => { e.preventDefault(); thumb.classList.add("over"); }));
    ["dragleave", "drop"].forEach((t) => thumb.addEventListener(t, (e) => { e.preventDefault(); thumb.classList.remove("over"); }));
    thumb.addEventListener("drop", async (e) => {
      const file = e.dataTransfer.files[0]; if (!file) return;
      try { setMedia(f, await uploadImage(file, f.dataset.folder)); toast("Image uploaded."); } catch (err) { toast(err.message); }
    });
  });

  // ---------------- gallery page dropzone ----------------
  $$("[data-dropzone]").forEach((zone) => {
    const input = $("[data-dropzone-input]", zone), count = $("[data-dropzone-count]", zone);
    const show = () => { count.textContent = input.files.length ? `${input.files.length} file(s) ready` : ""; zone.classList.toggle("ready", input.files.length > 0); };
    input.addEventListener("change", show);
    ["dragenter", "dragover"].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.add("over"); }));
    ["dragleave", "drop"].forEach((t) => zone.addEventListener(t, (e) => { e.preventDefault(); zone.classList.remove("over"); }));
    zone.addEventListener("drop", (e) => { const dt = new DataTransfer(); [...e.dataTransfer.files].forEach((f) => dt.items.add(f)); input.files = dt.files; show(); });
  });

  // ---------------- markdown editor ----------------
  const editor = $("[data-editor]");
  if (editor) {
    const body = $("textarea[name=body]", editor), out = $("[data-md-output]", editor), state = $("[data-autosave-status]", editor);
    $$("[data-md-before]", editor).forEach((b) => b.addEventListener("click", () => {
      const s = body.selectionStart, e = body.selectionEnd, sel = body.value.slice(s, e) || "text";
      body.setRangeText(`${b.dataset.mdBefore}${sel}${b.dataset.mdAfter}`, s, e, "end");
      body.focus(); body.dispatchEvent(new Event("input"));
    }));
    const preview = async () => {
      const res = await fetch(`${base}/admin/content/preview`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf() }, body: JSON.stringify({ body: body.value }) });
      out.innerHTML = (await res.json()).html; // server-rendered from the safe Markdown subset
    };
    $("[data-md-preview]", editor)?.addEventListener("click", async (e) => {
      out.hidden = !out.hidden; e.target.textContent = out.hidden ? "Preview" : "Hide preview";
      editor.classList.toggle("previewing", !out.hidden);
      if (!out.hidden) await preview();
    });
    let dirty = false, pt;
    editor.addEventListener("input", () => { dirty = true; if (!out.hidden) { clearTimeout(pt); pt = setTimeout(preview, 400); } });
    editor.addEventListener("submit", () => { dirty = false; });
    if (editor.dataset.autosave) setInterval(async () => {
      if (!dirty) return;
      dirty = false;
      const res = await fetch(editor.dataset.autosave, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "x-csrf-token": csrf() }, body: JSON.stringify({ title: $("[name=title]", editor).value, excerpt: $("[name=excerpt]", editor).value, body: body.value }) }).catch(() => null);
      state.textContent = res && res.ok ? `Autosaved at ${new Date().toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}` : "Autosave failed — save manually.";
    }, 8000);
    addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });
  }

  // ---------------- journal totals ----------------
  const journal = $("[data-journal]");
  if (journal) {
    const total = (p) => $$(`[name^=${p}_]`, journal).reduce((s, i) => s + (Number(i.value.replace(/[^\d.]/g, "")) || 0), 0);
    const fmt = (n) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(n);
    journal.addEventListener("input", () => {
      const dr = total("dr"), cr = total("cr");
      $("[data-journal-dr]", journal).textContent = fmt(dr); $("[data-journal-cr]", journal).textContent = fmt(cr);
      const st = $("[data-journal-state]", journal);
      st.textContent = dr === cr && dr > 0 ? "Balanced ✓" : `Out of balance by ${fmt(Math.abs(dr - cr))}`;
      st.classList.toggle("ok", dr === cr && dr > 0);
    });
  }
})();
