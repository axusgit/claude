// WAN public IP check (Andy 12/28): WANs on DHCP get a new public IP from the ISP, often after an
// outage. Meraki shows the new address; PRTG keeps pinging the old one. Runs as AMS source
// "wanip" every 5 min and compares EVERY PRTG device named "<FIREWALL>-WAN<n>" with Meraki's wan<n>:
//   match     PRTG host = Meraki public IP                                   -> OK item
//   fix       differs, PRTG Ping DOWN 10+ min, Meraki uplink active/ready     -> PRTG host changed to
//             the Meraki IP, read back, scan now, email                       -> OK item "updated"
//   wait      differs, Ping down < 10 min                                     -> OK item, next pass decides
//   mismatch  differs while Ping is UP (static IP block, or the old IP was
//             re-assigned to someone who answers ping), or the new IP is
//             already pinged by another PRTG device                          -> WARNING item, nothing changed
// ONLY WANs that get their address by DHCP (Meraki uplink ipAssignedBy = "dhcp", Andy 12/28).
// Static WANs (incl. MX HA pairs on virtual IPs) are skipped: their PRTG host is set on purpose.
// WANs with no Meraki data (FortiGate, non-MX spares) are not checked either; both lists go in the note.
import nodemailer from "nodemailer";
import { config } from "./config.js";
import { pool } from "./db.js";
import { request } from "./http.js";
import type { ItemInput } from "./types.js";

const MIN = 60_000;
export const DOWN_FOR_MS = 10 * MIN;      // ignore short blips
const MERAKI_FRESH_MS = 20 * MIN;         // Meraki data must be recent
const RETRY_MS = 60 * MIN;                // same device + IP: try once an hour at most
// PRTG device prefix -> Meraki name prefix, where the two differ.
const MERAKI_ALIAS: Record<string, string> = { "BCOM-": "BCFHC-" };

export interface Row {
  id: string; client: string; name: string; status: string; status_since: string | Date;
  last_seen: string | Date; detail: Record<string, unknown> | null;
}
export type Action = "match" | "fix" | "wait" | "mismatch" | "no-ip";
export interface Check {
  action: Action; client: string; prtgName: string; sensorId: number; deviceId: number; iface: string;
  firewall: string; oldIp: string; newIp: string; uplinkStatus: string; prtgStatus: string; reason?: string;
}
export type Change = Check;

const PRIVATE = /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
export function publicIpv4(ip: unknown): ip is string {
  return typeof ip === "string" && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)
    && ip.split(".").every((x) => Number(x) <= 255) && !PRIVATE.test(ip);
}

const t = (x: string | Date) => new Date(x).getTime();

export function assess(rows: Row[], now = Date.now()): { checks: Check[]; unchecked: string[]; static: string[] } {
  // Meraki: firewall name (upper) -> uplinks, from "NET › FIREWALL WAN" items.
  type Up = { interface: string; status: string; publicIp?: string | null; ipAssignedBy?: string | null };
  const uplinks = new Map<string, Up[]>();
  for (const r of rows) {
    if (!r.id.startsWith("meraki:wan:") || now - t(r.last_seen) > MERAKI_FRESH_MS) continue;
    const fw = (r.name.split(" › ").pop() ?? "").replace(/\s+WAN$/i, "").trim().toUpperCase();
    const list = (r.detail?.uplinks as Up[]) ?? [];
    if (fw && list.length) uplinks.set(fw, list);
  }
  const hostOwner = new Map<string, string>();      // host -> PRTG device pinging it
  for (const r of rows) if (r.id.startsWith("prtg:")) hostOwner.set(String(r.detail?.host ?? ""), r.name.split(" › ")[0]);
  const checks: Check[] = [];
  const unchecked: string[] = [];
  const statics: string[] = [];
  for (const r of rows) {
    if (!r.id.startsWith("prtg:") || r.detail?.type !== "Ping") continue;
    const device = r.name.split(" › ")[0];
    const m = /^(.+)-WAN(\d+)$/i.exec(device);
    if (!m) continue;
    const fwName = m[1].toUpperCase();
    const alias = Object.entries(MERAKI_ALIAS).find(([a]) => fwName.startsWith(a));
    const list = uplinks.get(fwName) ?? (alias ? uplinks.get(alias[1] + fwName.slice(alias[0].length)) : undefined);
    const u = list?.find((x) => x.interface.toLowerCase() === `wan${m[2]}`);
    const sensorId = Number(r.id.slice(5)), deviceId = Number(r.detail?.device_id);
    if (!list || !u || !sensorId || !deviceId) { unchecked.push(device); continue; }
    if (u.ipAssignedBy !== "dhcp") { statics.push(device); continue; }
    const expected = u.publicIp;
    const base = { client: r.client, prtgName: device, sensorId, deviceId, iface: `WAN${m[2]}`, firewall: m[1],
      oldIp: String(r.detail?.host ?? ""), newIp: String(expected ?? ""), uplinkStatus: u.status, prtgStatus: r.status };
    let action: Action;
    let reason: string | undefined;
    if (!["active", "ready"].includes(u.status) || !publicIpv4(u.publicIp)) action = "no-ip";
    else if (expected === base.oldIp) action = "match";
    else if (hostOwner.has(base.newIp)) { action = "mismatch"; reason = `${base.newIp} is already pinged by PRTG device ${hostOwner.get(base.newIp)}`; }
    else if (r.status === "crit") action = now - t(r.status_since) >= DOWN_FOR_MS ? "fix" : "wait";
    else { action = "mismatch"; reason = "the PRTG ping still answers (static IP block, or the old address now belongs to someone else)"; }
    checks.push({ action, reason, ...base });
  }
  return { checks, unchecked, static: statics };
}

// Back-compat for tests: the checks that change PRTG.
export function findChanges(rows: Row[], now = Date.now()): Check[] {
  return assess(rows, now).checks.filter((c) => c.action === "fix").map(({ action: _a, reason: _r, ...c }) => c as Check);
}

async function prtgCall(path: string): Promise<string> {
  const sep = path.includes("?") ? "&" : "?";
  const r = await request(`${config.prtg.url}${path}${sep}apitoken=${encodeURIComponent(config.prtg.writeToken || config.prtg.token)}`,
    { insecure: true, timeoutMs: 30000 });
  if (r.status >= 300) throw new Error(`PRTG HTTP ${r.status}: ${r.body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)}`);
  return r.body;
}

async function email(c: Change, error: string | null): Promise<void> {
  if (!config.mail.host) return;
  const ok = !error;
  const subject = ok
    ? `Public IP changed: ${c.firewall} ${c.iface} is now ${c.newIp} (PRTG updated)`
    : `Public IP changed: ${c.firewall} ${c.iface} is now ${c.newIp} (PRTG update FAILED)`;
  const lines = [
    `${c.client} · ${c.firewall} ${c.iface}`,
    `Old public IP: ${c.oldIp}`,
    `New public IP: ${c.newIp} (from the Meraki dashboard, uplink ${c.uplinkStatus})`,
    "",
    ok
      ? `PRTG device "${c.prtgName}" now pings ${c.newIp}; a scan was started, so the Ping sensor should turn green within a few minutes.`
      : `PRTG device "${c.prtgName}" could NOT be updated: ${error}. It still pings ${c.oldIp}.`,
    "",
    "If something else uses this address (VPN peers, firewall allow lists, DNS records, vendor whitelists), update it too.",
    `PRTG sensor: ${config.prtg.url}/sensor.htm?id=${c.sensorId}`,
  ];
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const tr = nodemailer.createTransport({
    host: config.mail.host, port: config.mail.port, secure: false,
    auth: config.mail.user ? { user: config.mail.user, pass: config.mail.pass } : undefined,
  });
  await tr.sendMail({
    from: config.mail.from, sender: config.mail.sender,
    envelope: { from: config.mail.sender, to: config.mail.digestTo },
    to: config.mail.digestTo.join(", "), subject,
    text: lines.join("\n"),
    html: `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111827;">${lines.map((l) => l ? esc(l) : "&nbsp;").join("<br>")}</div>`,
  });
}

async function applyFix(c: Check): Promise<string | null> {
  const recent = await pool.query(
    "select ok, error from wan_ip_change where sensor_id = $1 and new_ip = $2 and at > now() - make_interval(secs => $3) order by at desc limit 1",
    [c.sensorId, c.newIp, RETRY_MS / 1000]);
  if (recent.rowCount) return recent.rows[0].ok ? null : String(recent.rows[0].error);
  let error: string | null = null;
  try {
    await prtgCall(`/api/setobjectproperty.htm?id=${c.deviceId}&name=host&value=${encodeURIComponent(c.newIp)}`);
    // PRTG can answer 200 without applying it: read the host back.
    const back = await prtgCall(`/api/getobjectproperty.htm?id=${c.deviceId}&name=host&show=text`);
    const got = /<result>([^<]*)<\/result>/i.exec(back)?.[1]?.trim() ?? back.trim();
    if (got !== c.newIp) throw new Error(`PRTG still shows host ${got || "(empty)"}`);
    await prtgCall(`/api/scannow.htm?id=${c.sensorId}`);
  } catch (e) { error = e instanceof Error ? e.message : String(e); }
  await pool.query(
    `insert into wan_ip_change (client, device, iface, sensor_id, device_id, old_ip, new_ip, ok, error)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [c.client, c.prtgName, c.iface, c.sensorId, c.deviceId, c.oldIp, c.newIp, !error, error]);
  // Keep AMS in step right away, so the next pass doesn't see the old IP again.
  if (!error) await pool.query("update item set detail = jsonb_set(detail, '{host}', to_jsonb($2::text)) where id = $1", [`prtg:${c.sensorId}`, c.newIp]);
  // A success is always emailed; a failure once per device + new IP (it retries hourly).
  const failedBefore = error ? (await pool.query(
    "select 1 from wan_ip_change where sensor_id = $1 and new_ip = $2 and not ok and at < now() - interval '1 minute' limit 1",
    [c.sensorId, c.newIp])).rowCount : 0;
  if (!failedBefore) await email(c, error).catch((e) => console.error("wanip email:", e));
  console.log(`wanip: ${c.prtgName} ${c.oldIp} -> ${c.newIp} ${error ? `FAILED ${error}` : "updated"}`);
  return error;
}

// AMS source "wanip": one item per checked WAN.
export async function collectWanIp(): Promise<{ items: ItemInput[]; note: string }> {
  const r = await pool.query<Row>("select id, client, name, status, status_since, last_seen, detail from item where id like 'prtg:%' or id like 'meraki:wan:%'");
  const { checks, unchecked, static: statics } = assess(r.rows);
  const items: ItemInput[] = [];
  let fixed = 0, mism = 0;
  for (const c of checks) {
    let status: ItemInput["status"] = "ok";
    let summary: string;
    if (c.action === "fix") {
      const err = await applyFix(c);
      if (err) { status = "warn"; summary = `New public IP ${c.newIp} (Meraki), PRTG still pings ${c.oldIp}: update failed, ${err}`; }
      else { fixed++; summary = `Public IP changed ${c.oldIp} -> ${c.newIp}; PRTG updated automatically`; }
    } else if (c.action === "mismatch") {
      mism++; status = "warn";
      summary = `PRTG pings ${c.oldIp} but Meraki shows ${c.iface.toLowerCase()} = ${c.newIp} (${c.uplinkStatus}). Not changed automatically: ${c.reason}. Fix the host in PRTG if Meraki is right.`;
    } else if (c.action === "wait") summary = `Meraki shows ${c.newIp}, PRTG pings ${c.oldIp} and is down; PRTG will be updated if it stays down 10 min`;
    else if (c.action === "no-ip") summary = `Meraki has no public IP for ${c.iface.toLowerCase()} (${c.uplinkStatus}); PRTG pings ${c.oldIp}`;
    else summary = `Matches Meraki: ${c.oldIp}`;
    items.push({
      key: String(c.sensorId), client: c.client, category: "network", system: "WAN IP check",
      name: `${c.prtgName} › Public IP`, status, summary,
      link: `${config.prtg.url}/device.htm?id=${c.deviceId}`,
      detail: { prtg_ip: c.oldIp, meraki_ip: c.newIp, uplink: c.uplinkStatus, action: c.action },
    });
  }
  return { items, note: `${checks.length} DHCP WANs checked, ${fixed} updated, ${mism} mismatch; ${statics.length} static WANs skipped; not in Meraki: ${unchecked.join(", ") || "none"}` };
}
