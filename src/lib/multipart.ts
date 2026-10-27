export interface UploadedFile {
  field: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

/** Minimal multipart/form-data parser for bounded, already-buffered request bodies. */
export function parseMultipart(body: Buffer, contentType: string): { fields: Record<string, string | string[]>; files: UploadedFile[] } {
  const m = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!m) throw new Error("Missing multipart boundary");
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const fields: Record<string, string | string[]> = {};
  const files: UploadedFile[] = [];

  let pos = body.indexOf(boundary);
  while (pos !== -1) {
    const start = pos + boundary.length;
    if (body.slice(start, start + 2).toString() === "--") break;
    const next = body.indexOf(boundary, start);
    if (next === -1) break;
    const part = body.slice(start + 2, next - 2); // strip leading CRLF and trailing CRLF
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = part.slice(0, headerEnd).toString("utf8");
      const data = part.slice(headerEnd + 4);
      const name = headers.match(/name="([^"]*)"/i)?.[1] ?? "";
      const filename = headers.match(/filename="([^"]*)"/i)?.[1];
      const type = headers.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() ?? "application/octet-stream";
      if (filename !== undefined) {
        if (filename) files.push({ field: name, filename: filename.replace(/[\\/]/g, "_"), contentType: type, data });
      } else {
        const v = data.toString("utf8");
        const prev = fields[name];
        fields[name] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
      }
    }
    pos = next;
  }
  return { fields, files };
}

/** Detects image type from magic bytes; never trust the client-declared content type. */
export function sniffImage(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.slice(1, 4).toString() === "PNG") return { mime: "image/png", ext: "png" };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return { mime: "image/webp", ext: "webp" };
  if (buf.slice(0, 6).toString() === "GIF87a" || buf.slice(0, 6).toString() === "GIF89a") return { mime: "image/gif", ext: "gif" };
  return null;
}

/** Reads pixel dimensions for PNG/GIF/JPEG (best effort). */
export function imageSize(buf: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === "image/png") return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (mime === "image/gif") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (mime === "image/jpeg") {
      let i = 2;
      while (i < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + len;
      }
    }
  } catch { /* fall through */ }
  return null;
}
