// HTTPS health of Axus products and sites, plus TLS certificate expiry.
// Up = any HTTP answer below 500 (SSO-gated apps answer 302/401/403).
import { config } from "../config.js";
import { request } from "../http.js";
import type { ItemInput, Status } from "../types.js";

interface Check { name: string; url: string; client?: string }

export const WEB_CHECKS: Check[] = [
  { name: "Axus Hub", url: "https://hub.axustechnologies.com/" },
  { name: "Hub SSO (Authentik)", url: "https://id.hub.axustechnologies.com/-/health/live/" },
  { name: "Service Desk", url: "https://service.axustechnologies.com/" },
  { name: "ATRS", url: "https://atrs.axustechnologies.com/" },
  { name: "APMS", url: "https://apms.axustechnologies.com/" },
  { name: "eSign", url: "https://aesign.axustechnologies.com/" },
  { name: "Subcontractors", url: "https://subcontractors.hub.axustechnologies.com/" },
  { name: "Accounting (hub)", url: "https://accounting.hub.axustechnologies.com/" },
  { name: "ntfy (alerts)", url: "https://ntfy.hub.axustechnologies.com/v1/health" },
  { name: "ACAS", url: "https://acas.axustechnologies.com/" },
  { name: "File Share", url: "https://sp.axustechnologies.com/" },
  { name: "SRA", url: "https://sra.axustechnologies.com/" },
  { name: "Readiness Order", url: "https://rorder.axustechnologies.com/" },
  { name: "VoIP tester", url: "https://voiptest.axustechnologies.com/" },
  { name: "Axus website", url: "https://axustechnologies.com/" },
];

const CERT_WARN_DAYS = 14;
const CERT_CRIT_DAYS = 5;
const SLOW_MS = 8000;

async function runCheck(c: Check): Promise<ItemInput> {
  const host = new URL(c.url).hostname;
  const local = config.web.localHosts.includes(host);
  let status: Status;
  let summary: string;
  let certDays: number | null = null;
  try {
    const r = await request(c.url, {
      timeoutMs: 15000,
      connectHost: local ? config.web.localTarget : undefined,
      maxBody: 64 * 1024,
    });
    if (r.status >= 500) {
      status = "crit";
      summary = `HTTP ${r.status} in ${r.ms} ms`;
    } else {
      status = r.ms > SLOW_MS ? "warn" : "ok";
      summary = `HTTP ${r.status} in ${r.ms} ms${r.ms > SLOW_MS ? " (slow)" : ""}`;
    }
    if (r.certValidTo) {
      certDays = Math.floor((r.certValidTo.getTime() - Date.now()) / 86400000);
      if (certDays < CERT_CRIT_DAYS) status = "crit";
      else if (certDays < CERT_WARN_DAYS && status === "ok") status = "warn";
      summary += `, cert ${certDays} days left`;
    }
  } catch (e) {
    status = "crit";
    summary = `Unreachable: ${e instanceof Error ? e.message : String(e)}`;
  }
  return {
    key: host,
    client: c.client ?? "Axus",
    category: "apps",
    system: "Web",
    name: c.name,
    status,
    summary,
    link: c.url,
    detail: { certDays, viaTraefik: local },
  };
}

export async function collectWeb(): Promise<{ items: ItemInput[]; note: string }> {
  const items = await Promise.all(WEB_CHECKS.map(runCheck));
  return { items, note: `${items.length} sites` };
}
