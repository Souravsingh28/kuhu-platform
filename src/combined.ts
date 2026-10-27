import type { IncomingMessage, ServerResponse } from "node:http";
import { config, runtime } from "./config.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => unknown;

/**
 * One-port mode for cloud hosts that give a service a single address.
 * - If ERP_HOST is set and the request is for that hostname, the ERP answers.
 * - Otherwise requests under the ERP path (default /erp) go to the ERP with the prefix
 *   stripped; its redirects and page links are re-prefixed on the way out.
 * - Everything else is the public website and member area.
 */
export function combinedHandler(site: Handler, erp: Handler): Handler {
  const prefix = runtime.erpPathPrefix;
  return (req, res) => {
    const host = String(req.headers.host ?? "").split(":")[0].toLowerCase();
    if (config.erpHost && host === config.erpHost) return erp(req, res);
    const url = req.url ?? "/";
    if (prefix && (url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`))) {
      const rest = url.slice(prefix.length);
      req.url = rest.startsWith("/") ? rest : `/${rest}`;
      prefixResponse(res, prefix);
      return erp(req, res);
    }
    return site(req, res);
  };
}

const LINK_ATTRS = /\b(href|src|action|formaction|data-autosave)="(\/(?!\/)[^"]*)"/g;

function prefixResponse(res: ServerResponse, prefix: string) {
  const fix = (v: string) => (v.startsWith("/") && !v.startsWith("//") && v !== prefix && !v.startsWith(`${prefix}/`) && !v.startsWith(`${prefix}?`) ? `${prefix}${v}` : v);
  let html = false;
  const writeHead = res.writeHead.bind(res) as (status: number, headers?: Record<string, unknown>) => ServerResponse;
  (res as unknown as { writeHead: unknown }).writeHead = (status: number, headers?: Record<string, unknown>) => {
    if (headers && typeof headers === "object") {
      for (const k of Object.keys(headers)) {
        const lk = k.toLowerCase();
        if (lk === "location") headers[k] = fix(String(headers[k]));
        if (lk === "content-type") html = String(headers[k]).includes("text/html");
      }
    }
    return writeHead(status, headers);
  };
  const end = res.end.bind(res) as (chunk?: unknown, ...rest: unknown[]) => ServerResponse;
  (res as unknown as { end: unknown }).end = (chunk?: unknown, ...rest: unknown[]) => {
    if (html && chunk != null && typeof chunk !== "function") {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      chunk = text.replace(LINK_ATTRS, (_m, attr: string, value: string) => `${attr}="${fix(value)}"`);
    }
    return end(chunk, ...rest);
  };
}
