// 3CX license per PBX, from the PBX's own management-console log (Andy 12/24: one
// method for every edition, no 3CX config changes; the XAPI needs the AI edition and
// the license in the 3CX DB is an encrypted blob).
//
// Every PBX logs, as part of its license check (every 2 days) and daily at 09:00:
//   [MyPhone.License] Right now is 40.06:03:14.2453510 before license is expired (40 days)
//   [MyPhone.License] Number of extensions: 27, licensed maximum: 40, Chat sent: False
// A relay on axus-mgmt01 (/root/ams/ams_3cx_relay.py) reads those lines over SSH (read-only
// grep of the last 4 days of logs) and pushes them raw; all interpretation is here.
import { clientFromResource } from "../clients.js";
import type { ItemInput, Status } from "../types.js";

const DAY = 24 * 3600_000;

export interface PbxLog { fqdn: string; tz?: string; lines?: string[]; error?: string }

export function pbxClient(fqdn: string): string {
  const host = fqdn.split(".")[0].replace(/^3cx/, "");
  if (/^ecc-srv/.test(host)) return "CHNWF";
  return clientFromResource(host.replace(/-/g, ""));
}

// "2026-12-24 03:56:45.755" + "-0500" → epoch ms
function lineTime(line: string, tz: string): number {
  const m = line.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/);
  if (!m) return NaN;
  const z = /^[+-]\d{4}$/.test(tz) ? `${tz.slice(0, 3)}:${tz.slice(3)}` : "Z";
  return Date.parse(`${m[1]}T${m[2]}${z}`);
}

const fmtDate = (t: number) => new Date(t).toLocaleDateString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric" });

export function licenseFromLog(p: PbxLog, now = Date.now()): ItemInput {
  const base = { key: `${p.fqdn}:license`, client: pbxClient(p.fqdn), category: "phones" as const, system: "3CX",
    name: `${p.fqdn} license`, link: `https://${p.fqdn}/#/office/licensing` };
  if (p.error) return { ...base, status: "unknown", summary: `Could not read the PBX log: ${p.error}` };
  const tz = p.tz ?? "-0500";
  const lines = [...(p.lines ?? [])].sort(); // timestamps first → chronological
  let exp: number | null = null;
  let expSeen: number | null = null;
  let used: number | null = null;
  let max: number | null = null;
  for (const l of lines) {
    const e = l.match(/Right now is (\d+)\.(\d{2}):(\d{2}):(\d{2})[\d.]* before license is expired/);
    if (e) {
      const t = lineTime(l, tz);
      if (Number.isFinite(t)) {
        exp = t + Number(e[1]) * DAY + ((Number(e[2]) * 60 + Number(e[3])) * 60 + Number(e[4])) * 1000;
        expSeen = t;
      }
    }
    const x = l.match(/Number of extensions: (\d+), licensed maximum: (\d+)/);
    if (x) { used = Number(x[1]); max = Number(x[2]); }
  }

  let status: Status = "ok";
  const parts: string[] = [];
  if (exp !== null) {
    const d = Math.floor((exp - now) / DAY);
    if (d < 0) { status = "crit"; parts.push(`License EXPIRED ${fmtDate(exp)}`); }
    else {
      if (d <= 14) status = "crit"; else if (d <= 30) status = "warn";   // 3CX itself warns at 30 days
      parts.push(`License expires ${fmtDate(exp)} (${d} days)`);
    }
  } else parts.push("Expiry not in the last 4 days of logs");
  if (used !== null && max !== null) {
    const full = used >= max;
    if (full && status === "ok") status = "warn";
    parts.push(`${used} of ${max} extensions${full ? " (LIMIT REACHED)" : used >= max * 0.9 ? " (near limit)" : ""}`);
  }
  if (exp === null && used === null) status = "unknown";
  return { ...base, status, summary: parts.join(" · "),
    detail: { expiration: exp ? new Date(exp).toISOString() : null, expirationLoggedAt: expSeen ? new Date(expSeen).toISOString() : null, extensions: used, maxExtensions: max } };
}

export function normalize3cx(p: { pbxs: PbxLog[]; now?: string }): { items: ItemInput[]; note: string } {
  const now = p.now ? Date.parse(p.now) : Date.now();
  const items = (p.pbxs ?? []).filter((x) => x.fqdn).map((x) => licenseFromLog(x, Number.isFinite(now) ? now : Date.now()));
  const bad = items.filter((i) => i.status === "unknown").length;
  return { items, note: `${items.length} PBXs${bad ? `, ${bad} unreadable` : ""} (PBX logs read by axus-mgmt01)` };
}
