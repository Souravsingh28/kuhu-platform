import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "../config.ts";
import { all, insert, one, run } from "../db/index.ts";
import { clock } from "../lib/clock.ts";
import { imageSize, sniffImage, type UploadedFile } from "../lib/multipart.ts";
import { newId, signPath } from "../lib/security.ts";
import { audit } from "./audit.ts";

export interface MediaRow {
  id: string; filename: string; original_name: string; mime: string; size: number; width: number | null; height: number | null;
  alt: string; credit: string; license: string; visibility: "public" | "private"; folder: string; uploaded_by: string | null; created_at: string;
}

export const MAX_UPLOAD = 5 * 1024 * 1024;
export const FOLDERS = ["Library", "Journal", "Events", "Shop", "Community", "Brand", "Members", "Receipts", "People"];

export const getMedia = (id: string | null | undefined) => (id ? one<MediaRow>("SELECT * FROM media_assets WHERE id = ?", id) : undefined);

/** URL for rendering: public files are cacheable; private originals get a 15-minute signed link. */
export function mediaUrl(m: MediaRow | undefined | null): string | null {
  if (!m) return null;
  return m.visibility === "private" ? signPath(config.appSecret, `/media/${m.id}`, clock.ms() + 15 * 60_000) : `/media/${m.id}`;
}
export const mediaUrlById = (id: string | null | undefined) => mediaUrl(getMedia(id));

/**
 * Validates and stores an uploaded image. The type comes from the file's bytes, never the client.
 * Hook a malware scanner in here before accepting non-image types.
 */
export function saveUpload(file: UploadedFile | undefined, opts: { alt: string; visibility?: "public" | "private"; folder?: string; credit?: string; license?: string; actorId: string | null }): MediaRow {
  if (!file || !file.data.length) throw new Error("Choose an image to upload.");
  if (file.data.length > MAX_UPLOAD) throw new Error("Images are limited to 5 MB.");
  const kind = sniffImage(file.data);
  if (!kind) throw new Error("Only PNG, JPEG, WebP or GIF images are accepted.");
  const id = newId("med");
  const filename = `${id}.${kind.ext}`;
  mkdirSync(config.uploadDir, { recursive: true });
  writeFileSync(join(config.uploadDir, filename), file.data);
  const size = imageSize(file.data, kind.mime);
  const alt = (opts.alt || file.filename.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ")).slice(0, 300);
  insert("media_assets", {
    id, filename, original_name: file.filename.slice(0, 120), mime: kind.mime, size: file.data.length, width: size?.width ?? null, height: size?.height ?? null,
    alt, credit: (opts.credit ?? "").slice(0, 200), license: (opts.license ?? "").slice(0, 200), visibility: opts.visibility ?? "public",
    folder: FOLDERS.includes(opts.folder ?? "") ? opts.folder : "Library", scan_status: "clean", uploaded_by: opts.actorId, created_at: clock.iso(),
  });
  audit(opts.actorId, "media.uploaded", { type: "media", id }, { meta: { folder: opts.folder, size: file.data.length } });
  return getMedia(id)!;
}

export function deleteMedia(id: string, actorId: string) {
  const m = getMedia(id);
  if (!m) throw new Error("Not found.");
  try { unlinkSync(join(config.uploadDir, m.filename)); } catch { /* already gone */ }
  run("DELETE FROM media_assets WHERE id = ?", id);
  audit(actorId, "media.deleted", { type: "media", id });
}

export function listMedia(opts: { q?: string; folder?: string; limit?: number; includePrivate?: boolean } = {}) {
  const where = ["1 = 1"];
  const params: string[] = [];
  if (!opts.includePrivate) where.push("visibility = 'public'");
  if (opts.folder) { where.push("folder = ?"); params.push(opts.folder); }
  if (opts.q) { where.push("(original_name LIKE ? OR alt LIKE ?)"); params.push(`%${opts.q}%`, `%${opts.q}%`); }
  return all<MediaRow>(`SELECT * FROM media_assets WHERE ${where.join(" AND ")} AND folder != 'Members' ORDER BY created_at DESC LIMIT ${opts.limit ?? 120}`, ...params);
}
