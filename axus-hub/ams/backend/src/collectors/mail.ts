// Alert emails: 3CX, client Azure backup alerts and ESO FortiGate only report by
// email (to the noc@ group). AMS has its own hidden member of that group,
// ams@axustechnologies.com, and reads it through Microsoft Graph with an app that
// Exchange limits to Mail.Read on that one mailbox (RBAC for Applications).
//
// Each email becomes a stored event (mail_event); every run rebuilds the items
// from the recent events, because email only says "something happened", never
// "it's fine now". Rules per kind live in buildItems().
import { config } from "../config.js";
import { pool } from "../db.js";
import { clientFromResource, clientName, isClientSpecific } from "../clients.js";
import { fmtEt, request } from "../http.js";
import type { ItemInput, Status } from "../types.js";

export interface MailMsg {
  id: string; // internetMessageId (stable across mailboxes, so a backfill can't duplicate)
  received: string; // ISO
  from: string;
  fromName: string;
  subject: string;
  body: string; // plain text
}

export interface MailEvent {
  msg_id: string;
  at: string;
  source: "3cx" | "azure-backup" | "azure-alert" | "fortigate";
  kind: string;
  key: string; // what it is about: PBX fqdn, vault/entity, firewall
  client: string;
  data: Record<string, string>;
}

const H = 3600_000;

// ---------- parsing (pure) ----------

function pbxClient(fqdn: string, fromName: string): string {
  const tag = fromName.match(/3CX Communications System\s*-\s*(.+)$/i)?.[1]?.trim();
  if (tag && isClientSpecific(clientName(tag))) return clientName(tag);
  const host = fqdn.split(".")[0].replace(/^3cx/, "");
  if (/^ecc-srv/.test(host)) return "CHNWF";
  return clientFromResource(host.replace(/-/g, ""));
}

const IGNORE_3CX = /A New Update is Available|Update Successful|SSL Certificate Renewal|SMTP Test|has been changed|account details/i;

export function parseMail(m: MailMsg): MailEvent | null {
  const s = m.subject.replace(/^(FW|Fwd|RE):\s*/i, "").trim();
  const base = { msg_id: m.id, at: m.received };

  // 3CX: "3CX Notification: <event> - <fqdn>" / "3CX Alert: <event> - System wide"
  if (/^3CX (Notification|Alert)?:?\s/i.test(s) || /^3CX Backup Complete/i.test(s)) {
    if (IGNORE_3CX.test(s)) return null;
    let fqdn = s.match(/\s-\s([a-z0-9-]+(\.[a-z0-9-]+)*\.(3cx\.[a-z.]+|my3cx\.[a-z.]+))\s*$/i)?.[1]?.toLowerCase();
    if (!fqdn) fqdn = (m.body.match(/\b([a-z0-9-]+\.(?:my)?3cx\.(?:us|net|com|eu))\b/i)?.[1] ?? "").toLowerCase();
    const tag = m.fromName.match(/3CX Communications System\s*-\s*(.+)$/i)?.[1]?.trim();
    const key = fqdn || (tag ? tag.toLowerCase() : "unknown-pbx");
    const client = pbxClient(fqdn ?? "", m.fromName);
    const e = (kind: string, data: Record<string, string> = {}): MailEvent => ({ ...base, source: "3cx", kind, key, client, data });
    if (/Backup Complete/i.test(s)) return e("backup-ok");
    if (/Backup/i.test(s) && /fail|error/i.test(s)) return e("backup-failed", { text: s });
    if (/License Limit/i.test(s)) return e("license", { text: firstLine(m.body) || s });
    if (/Trunk/i.test(s)) return e("trunk", { text: s.replace(/^3CX (Alert|Notification):\s*/i, "").replace(/\s*-\s*System wide$/i, "") });
    if (/Stopped Services/i.test(s)) return e("services", { text: firstLine(m.body) || "Services stopped" });
    if (/Recordings quota/i.test(s)) return e("quota", { text: s.replace(/^3CX (Notification:)?\s*/i, "") });
    const e911 = s.match(/Emergency Number Dialed\s*-\s*(E-?\d*\s*9[13]{2}[^-]*?)\s*-\s*(.+)$/i);
    if (e911) {
      if (/933/.test(e911[1])) return null; // 933 = 911 address test line
      return e("e911", { route: e911[1].trim(), site: e911[2].trim() });
    }
    if (/Emergency/i.test(s)) return e("e911", { route: "911", site: s });
    if (/^3CX Alert:/i.test(s)) return e("alert", { text: s.replace(/^3CX Alert:\s*/i, "") });
    return null; // voicemail, missed calls, queue notices: not monitoring
  }

  // Azure activity-log backup alerts from client tenants:
  // "Important notice: Azure Monitor alert chcp-backup-alert was activated"
  const act = s.match(/Azure Monitor alert (\S+) was activated/i);
  if (act) {
    const body = m.body;
    const vault = body.match(/was activated for '([^']+)'/)?.[1] ?? body.match(/VAULTS\/([A-Z0-9-]+)/i)?.[1] ?? "?";
    const level = body.match(/Level\s+(\w+)/)?.[1] ?? "Informational";
    const op = body.match(/Operation name\s+(\S+)/)?.[1] ?? "";
    const entity = body.match(/"Entity Name"\s*:\s*"([^"]+)"/)?.[1] ?? "";
    const sub = body.match(/Subscription name:\s*(\S+)/)?.[1] ?? act[1].split("-")[0];
    const client = subClient(sub);
    if (/backup\/action/i.test(op) && /^informational$/i.test(level) && entity) {
      return { ...base, source: "azure-backup", kind: "backup-started", key: `${vault.toUpperCase()}/${entity.toLowerCase()}`, client, data: { vault: vault.toUpperCase(), entity, alert: act[1] } };
    }
    return { ...base, source: "azure-alert", kind: /^(error|critical)$/i.test(level) ? "crit" : /^warning$/i.test(level) ? "warn" : "info",
      key: `${act[1]}/${vault}`, client, data: { alert: act[1], vault, level, op, entity } };
  }
  // Metric/log alerts: "Fired:Sev1 Azure Monitor Alert <rule> on <resource>" / "Resolved:..."
  const fr = s.match(/^(Fired|Resolved):\s*Sev(\d)\s+Azure Monitor Alert\s+(.+?)\s+on\s+(\S+)/i);
  if (fr) {
    if (/VM Availability/i.test(fr[3])) return null; // the Azure collector already watches VMs
    return { ...base, source: "azure-alert", kind: /^resolved$/i.test(fr[1]) ? "resolved" : Number(fr[2]) <= 1 ? "crit" : "warn",
      key: `${fr[3]}/${fr[4]}`.toLowerCase(), client: clientFromResource(fr[4]), data: { alert: fr[3], vault: fr[4], level: `Sev${fr[2]}` } };
  }

  // FortiGate: "<NAME> FortiGate: <event>"
  const fg = s.match(/^(\S+) FortiGate:\s*(.+)$/i);
  if (fg) {
    const f = (label: string) => m.body.match(new RegExp(`^${label}:\\s*(.+)$`, "mi"))?.[1]?.trim() ?? "";
    const event = fg[2].trim();
    const level = f("Level") || m.body.match(/level="(\w+)"/)?.[1] || "";
    const bad = /fail|disabled|lockout|bad attempt/i.test(event) || /status="failed"/.test(m.body);
    return { ...base, source: "fortigate", kind: bad ? "login-failed" : /login/i.test(event) ? "login" : /config/i.test(event) ? "config" : /^(alert|critical|emergency|error)$/i.test(level) ? "alert" : "info",
      key: `${fg[1].toLowerCase()}-fortigate`, client: clientName(fg[1]),
      data: { event, message: f("Message") || m.body.match(/msg="([^"]+)"/)?.[1] || "", device: f("Device") || m.body.match(/devname="([^"]+)"/)?.[1] || "", ip: m.body.match(/from (?:https?\()?(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? "" } };
  }
  return null;
}

function subClient(sub: string): string {
  const s = sub.toLowerCase();
  if (s === "chcp" || s.startsWith("evara")) return "Evara Health";
  return clientName(s);
}

function firstLine(body: string): string {
  return body.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 10)?.slice(0, 200) ?? "";
}

// ---------- items from events (pure) ----------

const PBX_LINK = (fqdn: string) => (fqdn.includes(".") ? `https://${fqdn}` : null);
const ago = (iso: string, now: number) => (now - Date.parse(iso)) / H;

export function buildItems(events: MailEvent[], now = Date.now()): ItemInput[] {
  const items: ItemInput[] = [];
  const by = new Map<string, MailEvent[]>();
  for (const e of events) {
    const k = `${e.source}|${e.key}`;
    (by.get(k) ?? by.set(k, []).get(k)!).push(e);
  }
  for (const list of by.values()) list.sort((a, b) => (a.at < b.at ? 1 : -1)); // newest first

  for (const [k, list] of by) {
    const [source, key] = k.split("|");
    const client = list[0].client;
    const latest = (kind: string) => list.find((e) => e.kind === kind);
    const within = (kind: string, hours: number) => list.filter((e) => e.kind === kind && ago(e.at, now) <= hours);

    if (source === "3cx") {
      const pbx = key;
      const link = PBX_LINK(pbx);
      const sys = "3CX";
      // Backup: warn after 7 days without one (Andy 12/28; was 26 h), or 1.5x the PBX's usual gap if longer.
      const ok = latest("backup-ok");
      const failed = latest("backup-failed");
      if (ok || failed) {
        const gaps = list.filter((e) => e.kind === "backup-ok").map((e) => Date.parse(e.at)).slice(0, 8);
        const med = gaps.length >= 2 ? median(gaps.slice(1).map((t, i) => (gaps[i] - t) / H)) : 24;
        const limit = Math.max(7 * 24, med * 1.5);
        let status: Status = "ok";
        let summary = ok ? `Last backup ${fmtEt(ok.at)}` : "No successful backup on record";
        if (failed && (!ok || failed.at > ok.at)) { status = "crit"; summary = `Backup failed ${fmtEt(failed.at)}: ${failed.data.text}`; }
        else if (ok && ago(ok.at, now) > limit) { status = "warn"; summary = `No backup since ${fmtEt(ok.at)} (expected every ${Math.round(med)} h)`; }
        items.push({ key: `3cx:${pbx}:backup`, client, category: "phones", system: sys, name: `${pbx} backup`, status, summary, link,
          since: status === "ok" ? ok?.at : (failed?.at ?? ok?.at) });
      }
      const lic = within("license", 26);
      if (latest("license")) items.push({ key: `3cx:${pbx}:license`, client, category: "phones", system: sys, name: `${pbx} license`,
        status: lic.length ? "warn" : "ok",
        summary: lic.length ? `License limit reached (${fmtEt(lic[0].at)}${lic.length > 1 ? `, ${lic.length}x in 26 h` : ""})` : `No license limit notices since ${fmtEt(latest("license")!.at)}`,
        link, since: lic.length ? lic[lic.length - 1].at : null });
      const tr = within("trunk", 2);
      if (latest("trunk")) items.push({ key: `3cx:${pbx}:trunk`, client, category: "phones", system: sys, name: `${pbx} trunk`,
        status: tr.length ? "warn" : "ok",
        summary: tr.length ? `${tr[0].data.text} (${tr.length}x in last 2 h, latest ${fmtEt(tr[0].at)})` : `No trunk errors since ${fmtEt(latest("trunk")!.at)}`,
        link, since: tr.length ? tr[tr.length - 1].at : null });
      const sv = within("services", 6);
      if (latest("services")) items.push({ key: `3cx:${pbx}:services`, client, category: "phones", system: sys, name: `${pbx} services`,
        status: sv.length ? "crit" : "ok",
        summary: sv.length ? `Services stopped ${fmtEt(sv[0].at)}: ${sv[0].data.text}` : `No stopped-service notices since ${fmtEt(latest("services")!.at)}`,
        link, since: sv.length ? sv[sv.length - 1].at : null });
      const q = within("quota", 24 * 7);
      if (q.length) items.push({ key: `3cx:${pbx}:quota`, client, category: "phones", system: sys, name: `${pbx} recordings quota`,
        status: "warn", summary: `${q[0].data.text} (${fmtEt(q[0].at)})`, link, since: q[0].at });
      const al = within("alert", 6);
      if (al.length) items.push({ key: `3cx:${pbx}:alert`, client, category: "phones", system: sys, name: `${pbx} alert`,
        status: "warn", summary: `${al[0].data.text} (${fmtEt(al[0].at)})`, link, since: al[al.length - 1].at });
      const e9 = within("e911", 12);
      if (e9.length) items.push({ key: `3cx:${pbx}:e911`, client, category: "phones", system: sys, name: `${pbx} E911 call`,
        status: "warn", summary: e9.map((e) => `${e.data.site} ${fmtEt(e.at)}`).slice(0, 3).join("; ") + (e9.length > 3 ? ` +${e9.length - 3} more` : ""),
        link, since: e9[e9.length - 1].at });
    }

    if (source === "azure-backup") {
      const last = list[0];
      const late = ago(last.at, now) > 26;
      items.push({ key: `azbk:${key.toLowerCase()}`, client, category: "backups", system: "Azure Backup",
        name: `${last.data.vault} ${last.data.entity}`,
        status: late ? "warn" : "ok",
        summary: late ? `No backup job started since ${fmtEt(last.at)}` : `Last backup job started ${fmtEt(last.at)}`,
        link: null, since: late ? last.at : null });
    }

    if (source === "azure-alert") {
      const last = list[0];
      if (last.kind === "info" || last.kind === "resolved") continue;
      if (ago(last.at, now) > 24) continue;
      items.push({ key: `azal:${key.toLowerCase()}`, client, category: "backups", system: "Azure Monitor",
        name: `${last.data.vault} ${last.data.alert}`, status: last.kind === "crit" ? "crit" : "warn",
        summary: `${last.data.level}: ${last.data.op || last.data.alert} ${last.data.entity ?? ""} (${fmtEt(last.at)})`.replace(/\s+/g, " "),
        link: null, since: last.at });
    }

    if (source === "fortigate") {
      const bad = within("login-failed", 24);
      const al = within("alert", 24);
      const login = latest("login");
      const name = `${client} FortiGate${list[0].data.device ? ` (${list[0].data.device.replace(/\s*\(.*\)$/, "")})` : ""}`;
      const status: Status = bad.length || al.length ? "warn" : "ok";
      const parts: string[] = [];
      if (bad.length) parts.push(`${bad.length} failed/locked admin login${bad.length > 1 ? "s" : ""} in 24 h, latest ${fmtEt(bad[0].at)}: ${bad[0].data.message || bad[0].data.event}`);
      if (al.length) parts.push(`${al[0].data.event} (${fmtEt(al[0].at)})`);
      if (!parts.length) parts.push(login ? `No failed admin logins. Last admin login ${fmtEt(login.at)}${login.data.ip ? ` from ${login.data.ip}` : ""}` : "No failed admin logins");
      const cfg = within("config", 24);
      if (cfg.length) parts.push(`config changed ${fmtEt(cfg[0].at)}`);
      items.push({ key: `fg:${key}`, client, category: "network", system: "FortiGate", name, status, summary: parts.join(" · "),
        link: null, since: status === "ok" ? null : (bad[bad.length - 1] ?? al[al.length - 1]).at });
    }
  }
  return items;
}

function median(a: number[]): number {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 24;
}

// ---------- Graph + storage ----------

let cached: { token: string; exp: number } | null = null;
async function token(): Promise<string> {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const g = config.mailIngest;
  const r = await request(`https://login.microsoftonline.com/${g.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: g.clientId, client_secret: g.clientSecret, scope: "https://graph.microsoft.com/.default" }).toString(),
  });
  if (r.status !== 200) throw new Error(`Graph token HTTP ${r.status}: ${r.body.slice(0, 200)}`);
  const j = JSON.parse(r.body) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}

interface GraphMsg {
  internetMessageId?: string; id: string; subject?: string; receivedDateTime: string;
  from?: { emailAddress?: { address?: string; name?: string } }; body?: { content?: string };
}

async function fetchSince(sinceIso: string): Promise<MailMsg[]> {
  const t = await token();
  const mb = encodeURIComponent(config.mailIngest.mailbox);
  const qs = new URLSearchParams({
    $filter: `receivedDateTime ge ${sinceIso}`,
    $orderby: "receivedDateTime asc",
    $select: "id,internetMessageId,subject,receivedDateTime,from,body",
    $top: "50",
  });
  let url: string | undefined = `https://graph.microsoft.com/v1.0/users/${mb}/mailFolders/inbox/messages?${qs}`;
  const out: MailMsg[] = [];
  let guard = 0;
  while (url && guard++ < 40) {
    const r = await request(url, { headers: { Authorization: `Bearer ${t}`, Prefer: 'outlook.body-content-type="text"' } });
    if (r.status !== 200) throw new Error(`Graph HTTP ${r.status}: ${r.body.slice(0, 200)}`);
    const j = JSON.parse(r.body) as { value: GraphMsg[]; "@odata.nextLink"?: string };
    for (const m of j.value) out.push({
      id: m.internetMessageId || m.id, received: m.receivedDateTime, subject: m.subject ?? "",
      from: m.from?.emailAddress?.address ?? "", fromName: m.from?.emailAddress?.name ?? "", body: (m.body?.content ?? "").slice(0, 20000),
    });
    url = j["@odata.nextLink"];
  }
  return out;
}

export async function storeMessages(msgs: MailMsg[]): Promise<{ parsed: number; skipped: number }> {
  let parsed = 0;
  let skipped = 0;
  for (const m of msgs) {
    const e = parseMail(m);
    if (!e) { skipped++; continue; }
    const r = await pool.query(
      `insert into mail_event (msg_id, at, source, kind, key, client, data) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (msg_id) do nothing`,
      [e.msg_id, e.at, e.source, e.kind, e.key, e.client, JSON.stringify(e.data)],
    );
    parsed += r.rowCount ?? 0;
  }
  return { parsed, skipped };
}

export async function collectMail(): Promise<{ items: ItemInput[]; note: string }> {
  const kv = await pool.query<{ v: string }>("select v from kv where k = 'mail_since'");
  // Re-read a 10 minute overlap each time; duplicates are dropped by msg_id.
  const since = kv.rows[0]?.v ?? new Date(Date.now() - 2 * 24 * H).toISOString();
  const msgs = await fetchSince(new Date(Date.parse(since) - 10 * 60_000).toISOString().replace(/\.\d+Z$/, "Z"));
  const st = await storeMessages(msgs);
  const newest = msgs.reduce((a, m) => (m.received > a ? m.received : a), since);
  await pool.query("insert into kv (k, v) values ('mail_since', $1) on conflict (k) do update set v = excluded.v", [newest]);
  await pool.query("delete from mail_event where at < now() - interval '30 days'");

  const ev = await pool.query<MailEvent & { at: Date }>(
    "select msg_id, at, source, kind, key, client, data from mail_event where at > now() - interval '30 days'",
  );
  const events = ev.rows.map((r) => ({ ...r, at: new Date(r.at).toISOString() }));
  const items = buildItems(events);
  const lastMail = await pool.query<{ at: Date }>("select max(at) as at from mail_event");
  const lm = lastMail.rows[0]?.at ? fmtEt(new Date(lastMail.rows[0].at).toISOString()) : "none yet";
  return { items, note: `${config.mailIngest.mailbox}: ${events.length} alert emails in 30 days, latest ${lm} (+${st.parsed} new)` };
}
