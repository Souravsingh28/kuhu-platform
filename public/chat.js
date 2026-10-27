/* KUHU realtime rooms. Without JavaScript the composer posts as a normal form. */
(() => {
  "use strict";
  const shell = document.querySelector("[data-chat]");
  if (!shell) return;
  const $ = (s, r = document) => r.querySelector(s);
  const toast = (m) => window.KUHU?.toast(m);
  const room = shell.dataset.room, roomId = shell.dataset.roomId, me = shell.dataset.user;
  const canPost = shell.dataset.canPost === "1", isMod = shell.dataset.moderator === "1", threads = shell.dataset.threads === "1";
  const reactions = (shell.dataset.reactions || "").split(" ").filter(Boolean);
  const log = $("[data-log]", shell), typingEl = $("[data-typing]", shell), onlineEl = $("[data-online]", shell);
  const form = $("[data-composer]", shell), input = form && $("textarea", form), parentInput = form && $("[data-parent]", form);
  const replying = form && $("[data-replying]", form), threadBox = $("[data-thread]", shell), threadLog = $("[data-thread-log]", shell);
  const pinnedEl = $("[data-pinned]", shell);
  const AVATARS = { circle: "○", diamond: "◇", triangle: "△", moon: "☾", star: "✧", leaf: "❦" };
  const searching = new URLSearchParams(location.search).has("q");
  let pinnedIds = new Set();
  let ws, retry = 0, oldest = null, openThread = null, lastTyping = 0;
  const pending = new Map();

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const time = (iso) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" });
  const day = (iso) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short" });

  function textWithMentions(text) {
    const p = el("p", "msg-text");
    text.split(/(@[\p{L}\p{N}_.-]{2,40})/u).forEach((part) => {
      if (part.startsWith("@")) p.append(el("span", "mention", part)); else p.append(document.createTextNode(part));
    });
    return p;
  }

  function send(data) { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(data)); return true; } return false; }

  function render(m, inThread = false) {
    const a = el("article", `msg ${m.status}${m.isAnnouncement ? " is-announcement" : ""}${m.mine ? " mine" : ""}`);
    a.id = `${inThread ? "t" : "m"}-${m.id}`; a.dataset.id = m.id; a.dataset.created = m.createdAt;
    const av = el("span", `avatar avatar-sm${m.author.photo ? " has-photo" : ""}`, m.author.photo ? null : AVATARS[m.author.avatar] || m.author.name[0]);
    if (m.author.photo) av.append(Object.assign(document.createElement("img"), { src: m.author.photo, alt: "" }));
    a.append(av);
    const main = el("div", "msg-main");
    const meta = el("header", "msg-meta");
    meta.append(el("strong", null, m.author.name));
    if (m.author.verified) meta.append(el("span", "verified", "✓"));
    const t = el("time", null, `${day(m.createdAt)} · ${time(m.createdAt)}`); t.dateTime = m.createdAt; meta.append(t);
    if (m.isAnnouncement) meta.append(el("span", "pill pill-info", "Announcement"));
    if (m.status === "pending_review") meta.append(el("span", "pill pill-warn", "Awaiting review"));
    if (m.status === "masked") meta.append(el("span", "pill pill-warn", "Partly hidden"));
    if (m.pinned) meta.append(el("span", "pill pill-info", "Pinned"));
    main.append(meta);
    main.append(m.status === "removed" ? el("p", "msg-text removed", m.body) : textWithMentions(m.body));

    if (m.status !== "removed") {
      const rx = el("div", "msg-reactions");
      m.reactions.forEach((r) => {
        const b = el("button", `reaction${r.mine ? " mine" : ""}`, `${r.emoji} ${r.count}`); b.type = "button";
        b.setAttribute("aria-label", `${r.emoji} reaction, ${r.count}${r.mine ? ", including you" : ""}`);
        b.addEventListener("click", () => send({ t: "react", messageId: m.id, emoji: r.emoji }));
        rx.append(b);
      });
      main.append(rx);
      const actions = el("div", "msg-actions");
      if (reactions.length && canPost) {
        const picker = el("details", "react-picker"); const sum = el("summary", null, "React"); picker.append(sum);
        const row = el("div", "react-row");
        reactions.forEach((e) => { const b = el("button", null, e); b.type = "button"; b.addEventListener("click", () => { send({ t: "react", messageId: m.id, emoji: e }); picker.open = false; }); row.append(b); });
        picker.append(row); actions.append(picker);
      }
      if (threads && !inThread && !m.parentId) {
        const b = el("button", "link-button", m.replyCount ? `${m.replyCount} repl${m.replyCount === 1 ? "y" : "ies"}` : "Reply"); b.type = "button";
        b.addEventListener("click", () => showThread(m)); actions.append(b);
      }
      if (m.mine) { const b = el("button", "link-button", "Delete"); b.type = "button"; b.addEventListener("click", () => { if (confirm("Delete this message?")) send({ t: "delete", messageId: m.id }); }); actions.append(b); }
      else { const b = el("button", "link-button", "Report"); b.type = "button"; b.addEventListener("click", () => report(m)); actions.append(b); }
      if (isMod) {
        const p = el("button", "link-button", m.pinned ? "Unpin" : "Pin"); p.type = "button"; p.addEventListener("click", () => send({ t: "pin", messageId: m.id, pinned: !m.pinned })); actions.append(p);
        if (!m.mine) { const r = el("button", "link-button danger", "Remove"); r.type = "button"; r.addEventListener("click", () => { if (confirm("Remove this message for everyone?")) send({ t: "remove", messageId: m.id }); }); actions.append(r); }
      }
      main.append(actions);
    }
    a.append(main);
    return a;
  }

  function atBottom() { return log.scrollHeight - log.scrollTop - log.clientHeight < 80; }
  function scrollDown(force) { if (force || atBottom()) log.scrollTop = log.scrollHeight; }

  function upsert(m) {
    if (m.parentId) {
      if (openThread === m.parentId) { const ex = threadLog.querySelector(`#t-${CSS.escape(m.id)}`); const node = render(m, true); ex ? ex.replaceWith(node) : threadLog.append(node); }
      return;
    }
    const existing = document.getElementById(`m-${m.id}`);
    const node = render(m);
    if (existing) { existing.replaceWith(node); return; }
    const stick = atBottom();
    $(".chat-empty", log)?.remove();
    node.classList.add("msg-enter");
    log.append(node);
    scrollDown(stick || m.mine);
  }

  function renderPinned(list) {
    if (!pinnedEl) return;
    pinnedEl.replaceChildren(...list.map((p) => { const a = el("a", "pinned-item", `✧ ${p.author.name}: ${p.body.slice(0, 90)}`); a.href = `#m-${p.id}`; return a; }));
    pinnedEl.hidden = !list.length;
  }

  function showThread(m) {
    openThread = m.id;
    threadBox.hidden = false;
    threadLog.replaceChildren(render({ ...m, replyCount: 0 }, true));
    send({ t: "thread", room, parentId: m.id });
    if (form) { parentInput.value = m.id; replying.hidden = false; replying.textContent = `Replying to ${m.author.name}`; input.focus(); }
  }
  $("[data-close-thread]", shell)?.addEventListener("click", () => {
    openThread = null; threadBox.hidden = true;
    if (form) { parentInput.value = ""; replying.hidden = true; }
  });

  async function report(m) {
    const reason = prompt("What's wrong with this message? (harassment, spam, privacy, other…)");
    if (reason === null) return;
    const res = await fetch("/report", { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "x-csrf-token": window.KUHU.csrf() }, body: JSON.stringify({ target_type: "message", target_id: m.id, reason: reason.slice(0, 100) || "Other" }) });
    toast(res.ok ? "Thank you. A moderator will review this privately." : "Couldn't send the report.");
  }

  function addEarlierButton(count) {
    $(".load-earlier", log)?.remove();
    if (count < 50 || searching) return;
    const b = el("button", "btn small ghost load-earlier", "Load earlier messages"); b.type = "button";
    b.addEventListener("click", () => send({ t: "history", room, before: oldest }));
    log.prepend(b);
  }

  function onMessage(ev) {
    const d = JSON.parse(ev.data);
    switch (d.t) {
      case "hello": send({ t: "join", room }); break;
      case "joined":
        if (!searching) {
          log.replaceChildren(...d.messages.map((m) => render(m)));
          if (!d.messages.length) log.append(el("p", "chat-empty", "No messages yet. Say hello — gently."));
          oldest = d.messages[0]?.createdAt ?? null;
          addEarlierButton(d.messages.length);
          scrollDown(true);
        }
        renderPinned(d.pinned);
        pinnedIds = new Set(d.pinned.map((p) => p.id));
        break;
      case "history": {
        const h = log.scrollHeight;
        $(".load-earlier", log)?.remove();
        d.messages.slice().reverse().forEach((m) => { if (!document.getElementById(`m-${m.id}`)) log.prepend(render(m)); });
        oldest = d.messages[0]?.createdAt ?? oldest;
        addEarlierButton(d.messages.length);
        log.scrollTop = log.scrollHeight - h;
        break;
      }
      case "thread": d.messages.forEach((m) => upsert(m)); break;
      case "message": upsert(d.message); if (document.hasFocus()) send({ t: "read", room }); break;
      case "update":
        upsert(d.message);
        if (!d.message.parentId && d.message.pinned !== pinnedIds.has(d.message.id)) send({ t: "join", room }); // refresh pinned strip
        break;
      case "ack": {
        const f = pending.get(d.clientId); pending.delete(d.clientId);
        if (!d.ok) { toast(d.error || "Message not sent."); if (f != null && input && !input.value) input.value = f; }
        else { if (d.warning) toast(d.warning); if (d.message) upsert(d.message); }
        break;
      }
      case "presence":
        if (d.roomId !== roomId) break;
        onlineEl.replaceChildren(...d.online.map((u) => { const li = el("li"); li.append(el("span", "presence-dot"), el("span", "avatar avatar-sm", AVATARS[u.avatar] || "○"), el("span", null, u.id === me ? `${u.name} (you)` : u.name)); return li; }));
        break;
      case "typing":
        typingEl.textContent = `${d.name} is writing…`;
        clearTimeout(typingEl._t); typingEl._t = setTimeout(() => { typingEl.textContent = ""; }, 3000);
        break;
      case "revoked": toast(d.reason); setTimeout(() => location.reload(), 1200); break;
      case "notification": window.dispatchEvent(new CustomEvent("kuhu:notification", { detail: d })); break;
      case "error": toast(d.error); break;
    }
  }

  function connect() {
    ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    ws.addEventListener("open", () => { retry = 0; shell.classList.add("is-live"); });
    ws.addEventListener("message", onMessage);
    ws.addEventListener("close", (e) => {
      shell.classList.remove("is-live");
      if (e.code === 4001) { toast("Your session has ended."); return; }
      setTimeout(connect, Math.min(15000, 800 * 2 ** retry++));
    });
  }
  connect();
  setInterval(() => send({ t: "ping" }), 25000);

  if (form) {
    const autosize = () => { input.style.height = "auto"; input.style.height = `${Math.min(180, input.scrollHeight)}px`; };
    input.addEventListener("input", () => {
      autosize();
      if (Date.now() - lastTyping > 2500) { lastTyping = Date.now(); send({ t: "typing", room }); }
    });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    form.addEventListener("submit", (e) => {
      const body = input.value.trim();
      if (!body) { e.preventDefault(); return; }
      const clientId = `c${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
      const ok = send({ t: "send", room, body, parentId: parentInput.value || null, clientId, announcement: Boolean($("[data-announce]", form)?.checked) });
      if (!ok) return; // fall back to normal form post
      e.preventDefault();
      pending.set(clientId, body);
      input.value = ""; autosize();
    });
  }
  window.addEventListener("focus", () => send({ t: "read", room }));
  if (!canPost && form) form.hidden = true;
})();
