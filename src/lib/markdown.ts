import { escapeHtml } from "./html.ts";

/**
 * Small, safe Markdown subset for editorial content. Everything is escaped first; only
 * allow-listed constructs are turned back into markup. Raw HTML is never passed through.
 *
 * Blocks: # / ## / ### headings, > quotes, - lists, 1. lists, --- rules,
 *         ![alt](url) images, @[video](youtube-url) embeds, ::: gallery blocks.
 * Inline: **bold**, *italic*, `code`, [text](url).
 */
const SAFE_URL = /^(https:\/\/|http:\/\/|\/(?!\/)|mailto:)/i;

function safeUrl(u: string): string | null {
  const url = u.trim().replace(/&amp;/g, "&");
  return SAFE_URL.test(url) ? escapeHtml(url) : null;
}

function inline(text: string): string {
  let s = escapeHtml(text);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, href: string) => {
    const url = safeUrl(href);
    if (!url) return label;
    const ext = /^https?:/i.test(url) ? ' rel="noopener noreferrer" target="_blank"' : "";
    return `<a href="${url}"${ext}>${label}</a>`;
  });
  return s;
}

function youtubeId(url: string): string | null {
  const m = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/embed\/)([\w-]{6,20})/);
  return m ? m[1] : null;
}

function image(alt: string, src: string): string {
  const url = safeUrl(src);
  return url ? `<figure><img src="${url}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async">${alt ? `<figcaption>${escapeHtml(alt)}</figcaption>` : ""}</figure>` : "";
}

export function renderMarkdown(src: string): string {
  const lines = String(src ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: { type: "ul" | "ol"; items: string[] } | null = null;
  let quote: string[] = [];
  let gallery: string[] | null = null;

  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(" "))}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.type}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.type}>`); list = null; } };
  const flushQuote = () => { if (quote.length) { out.push(`<blockquote><p>${inline(quote.join(" "))}</p></blockquote>`); quote = []; } };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (gallery) {
      if (line.trim() === ":::") { out.push(`<div class="md-gallery">${gallery.join("")}</div>`); gallery = null; continue; }
      const m = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      if (m) gallery.push(image(m[1], m[2]));
      continue;
    }
    if (!line.trim()) { flushAll(); continue; }
    let m: RegExpMatchArray | null;
    if (line.trim() === "::: gallery") { flushAll(); gallery = []; continue; }
    if ((m = line.match(/^(#{1,3})\s+(.+)$/))) { flushAll(); const lvl = m[1].length + 1; out.push(`<h${lvl}>${inline(m[2])}</h${lvl}>`); continue; }
    if (/^-{3,}$/.test(line.trim())) { flushAll(); out.push("<hr>"); continue; }
    if ((m = line.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/))) { flushAll(); out.push(image(m[1], m[2])); continue; }
    if ((m = line.match(/^@\[video\]\(([^)\s]+)\)$/))) {
      flushAll();
      const id = youtubeId(m[1]);
      if (id) out.push(`<div class="md-video"><iframe src="https://www.youtube-nocookie.com/embed/${id}" title="Embedded video" loading="lazy" allow="encrypted-media; picture-in-picture" allowfullscreen></iframe></div>`);
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); flushList(); quote.push(m[1]); continue; }
    if ((m = line.match(/^\s*[-*]\s+(.+)$/))) {
      flushPara(); flushQuote();
      if (!list || list.type !== "ul") { flushList(); list = { type: "ul", items: [] }; }
      list.items.push(m[1]); continue;
    }
    if ((m = line.match(/^\s*\d+[.)]\s+(.+)$/))) {
      flushPara(); flushQuote();
      if (!list || list.type !== "ol") { flushList(); list = { type: "ol", items: [] }; }
      list.items.push(m[1]); continue;
    }
    flushList(); flushQuote();
    para.push(line.trim());
  }
  if (gallery) out.push(`<div class="md-gallery">${gallery.join("")}</div>`);
  flushAll();
  return out.join("\n");
}

/** Plain-text excerpt from Markdown source. */
export function plainText(src: string, max = 200): string {
  const t = String(src ?? "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#>*`_\-]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}
