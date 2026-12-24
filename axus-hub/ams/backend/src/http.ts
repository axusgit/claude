// Small node:https wrapper: per-request TLS options (PRTG has a self-signed
// cert), custom DNS (hairpin to Traefik), and access to the peer certificate.
import https from "node:https";
import http from "node:http";
import dns from "node:dns";
import net from "node:net";
import type { LookupFunction } from "node:net";
import type { TLSSocket } from "node:tls";

export interface HttpResult {
  status: number;
  body: string;
  ms: number;
  certValidTo?: Date;
  certError?: string;
  headers: http.IncomingHttpHeaders;
}

export interface HttpOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  insecure?: boolean; // skip TLS verification (self-signed sources only)
  timeoutMs?: number;
  connectHost?: string; // connect here instead of DNS(host); SNI + Host stay the URL's
  maxBody?: number;
}

export function request(url: string, o: HttpOpts = {}): Promise<HttpResult> {
  const u = new URL(url);
  const isHttps = u.protocol === "https:";
  const lib = isHttps ? https : http;
  const start = Date.now();
  let lookup: LookupFunction | undefined;
  if (o.connectHost) {
    const target = o.connectHost;
    lookup = ((_h: string, opts: dns.LookupOptions, cb: (...a: unknown[]) => void) =>
      dns.lookup(target, opts, cb as never)) as unknown as LookupFunction;
  }
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        method: o.method ?? "GET",
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        headers: { "User-Agent": "axus-ams/1", Accept: "application/json, */*", ...(o.headers ?? {}) },
        rejectUnauthorized: !o.insecure,
        servername: isHttps && !net.isIP(u.hostname) ? u.hostname : undefined,
        lookup,
        timeout: o.timeoutMs ?? 20000,
      },
      (res) => {
        let certValidTo: Date | undefined;
        if (isHttps) {
          const cert = (res.socket as TLSSocket).getPeerCertificate?.();
          if (cert && cert.valid_to) certValidTo = new Date(cert.valid_to);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        const max = o.maxBody ?? 20 * 1024 * 1024;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size <= max) chunks.push(c);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            ms: Date.now() - start,
            certValidTo,
            headers: res.headers,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`timeout after ${o.timeoutMs ?? 20000} ms`)));
    req.on("error", reject);
    if (o.body) req.write(o.body);
    req.end();
  });
}

export async function getJson<T = unknown>(url: string, o: HttpOpts = {}): Promise<T> {
  const r = await request(url, o);
  if (r.status < 200 || r.status >= 300) {
    throw new Error(`HTTP ${r.status} from ${new URL(url).host}: ${r.body.slice(0, 200)}`);
  }
  return JSON.parse(r.body) as T;
}

export function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// "Dec 18, 1:52 PM" in Eastern time, for summaries.
export function fmtEt(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (!Number.isFinite(t.getTime())) return String(iso);
  return t.toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";
}
