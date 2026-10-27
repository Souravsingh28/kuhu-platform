import { html } from "../lib/html.ts";
import { getMedia, mediaUrl } from "../domain/media.ts";

/**
 * Image field with two sources: pick from the media gallery, or upload a new file.
 * Progressive: the hidden input carries the media id; admin.js drives the gallery modal and upload.
 */
export function mediaField(opts: { name: string; label: string; value?: string | null; folder?: string; hint?: string }) {
  const m = getMedia(opts.value);
  const url = mediaUrl(m);
  return html`<div class="field full media-field" data-media-field data-folder="${opts.folder ?? "Library"}">
  <span class="label">${opts.label}</span>
  <div class="media-field-body">
    <div class="media-thumb ${url ? "has-image" : ""}" data-media-thumb>${url ? html`<img src="${url}" alt="${m!.alt}">` : html`<span aria-hidden="true">◇</span>`}</div>
    <div class="media-field-actions">
      <input type="hidden" name="${opts.name}" value="${m?.id ?? ""}" data-media-input>
      <button type="button" class="btn small" data-media-open>Choose from gallery</button>
      <label class="btn small ghost upload-btn">Upload file<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" data-media-upload></label>
      <button type="button" class="link-button" data-media-clear ${m ? "" : "hidden"}>Remove image</button>
      <span class="hint" data-media-status>${m ? `${m.original_name}` : opts.hint ?? "PNG, JPEG, WebP or GIF · up to 5 MB"}</span>
    </div>
  </div>
</div>`;
}

/** Inline image for cards; falls back to the brand symbol. */
export function cardImage(mediaId: string | null | undefined, alt: string) {
  const m = getMedia(mediaId);
  const url = mediaUrl(m);
  return url ? html`<img class="card-image" src="${url}" alt="${m!.alt || alt}" loading="lazy" decoding="async">` : "";
}
