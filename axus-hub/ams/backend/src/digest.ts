// Morning digest: one email a day at AMS_DIGEST_AT (ET) with every open issue.
import nodemailer from "nodemailer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { pool } from "./db.js";
import { getState, pruneHistory, type ItemState } from "./store.js";
import { SEVERITY } from "./types.js";
import { groupItems } from "./group.js";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function etParts(d = new Date()) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: config.timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(d);
  const g = (t: string) => f.find((p) => p.type === t)?.value ?? "";
  return { date: `${g("year")}-${g("month")}-${g("day")}`, time: `${g("hour")}:${g("minute")}` };
}

function fmtEt(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    timeZone: config.timezone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

const COLOR: Record<string, string> = { crit: "#dc2626", warn: "#d97706", unknown: "#6b7280" };
const LABEL: Record<string, string> = { crit: "Critical", warn: "Warning", unknown: "No data" };

type Ticket = ItemState["tickets"][number];
const TD = "padding:8px 10px;border-top:1px solid #e5e7eb;vertical-align:top;";
const clip = (s: string, n = 180) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const tStatus = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const tRef = (t: Ticket) => t.reference || `#${t.asd_id}`;
const ASD_OPEN = "https://service.axustechnologies.com/staff?open=";

export interface DigestGroup { label: string; status: string; items: ItemState[]; tickets: Ticket[]; untracked: number }

const tag = (t: Ticket) =>
  `<a href="${ASD_OPEN}${t.asd_id}" style="display:inline-block;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:10px;padding:1px 7px;font-size:11px;font-weight:600;text-decoration:none;white-space:nowrap;">${esc(tRef(t))}</a>`;
const tagLine = (t: Ticket) =>
  `<div style="margin-top:3px;">${tag(t)} <span style="color:#166534;font-size:11px;">${esc(tStatus(t.status))} · ${t.assignee ? esc(t.assignee) : "Unassigned"}</span></div>`;

// Veeam reports one problem twice: the job ("HOST › JOB") and an alarm ("Backup agent job
// state: JOB"). The email shows it once, on the job line, with the tickets of both.
export function mergeVeeamDupes(list: ItemState[]): ItemState[] {
  const veeam = (i: ItemState) => i.system.startsWith("Veeam");
  const jobs = new Map<string, ItemState>();
  const copies = list.map((i) => ({ ...i, tickets: [...i.tickets] }));
  for (const i of copies) if (veeam(i) && i.name.includes(" › ")) jobs.set(`${i.client}|${i.name.split(" › ").pop()}`, i);
  return copies.filter((i) => {
    if (!veeam(i) || i.name.includes(" › ")) return true;
    const m = /^[^:]+:\s+(\S+)$/.exec(i.name);
    const job = m ? jobs.get(`${i.client}|${m[1]}`) : undefined;
    if (!job) return true;
    for (const t of i.tickets) if (!job.tickets.some((x) => x.asd_id === t.asd_id)) job.tickets.push(t);
    if (SEVERITY[i.status] > SEVERITY[job.status]) job.status = i.status;
    return false;
  });
}

// What a line shows: Veeam "HOST › JOB" → the host, with the job underneath, and only the
// problem text (the run time is already in "since").
function display(i: ItemState): { title: string; sub: string; summary: string } {
  if (i.system.startsWith("Veeam")) {
    const parts = i.name.split(" › ");
    const summary = i.summary
      .replace(/^\w+, last ended [^·]+? ET · /, "")
      .replace(/^\w+ at [^:]+? ET: Job session for "[^"]*" finished with \w+\.\s*/, "")
      .trim() || i.summary;
    if (parts.length === 2) return { title: parts[0], sub: `Backup job ${parts[1]}`, summary };
    return { title: i.name, sub: "", summary };
  }
  return { title: i.name, sub: "", summary: i.summary };
}

// One block per site/device, as on the dashboard (group.ts): PCHG-CHA's PRTG + Meraki alerts
// sit under one header. A ticket is shown on the alerts it matches (asd.ts relatedTickets), so
// "HOST-ARMS-01" having a ticket doesn't make the Dentrix alerts look handled. Worst first; at the
// same severity, groups with alerts nobody has a ticket for come before fully ticketed ones.
export function digestGroups(list: ItemState[]): DigestGroup[] {
  const gs = groupItems(mergeVeeamDupes(list)).map((b) => {
    const m = new Map<number, Ticket>();
    for (const i of b.items) for (const t of i.tickets) if (!m.has(t.asd_id)) m.set(t.asd_id, t);
    const tickets = [...m.values()].sort((x, y) => (x.created_at < y.created_at ? 1 : -1));
    const status = b.items.reduce((w, i) => (SEVERITY[i.status] > SEVERITY[w] ? i.status : w), b.items[0].status);
    const one = b.items.length === 1 && b.info.label === b.items[0].name;
    const untracked = b.items.filter((i) => !i.tickets.length).length;
    return { label: one ? `${b.items[0].client} · ${b.items[0].system}` : b.info.label, status, items: b.items, tickets, untracked };
  });
  return gs
    .map((g, n) => ({ g, n }))
    .sort((x, y) => SEVERITY[y.g.status] - SEVERITY[x.g.status] || (x.g.untracked ? 0 : 1) - (y.g.untracked ? 0 : 1) || x.n - y.n)
    .map((x) => x.g);
}

function groupHtml(g: DigestGroup): string {
  // Whole group covered by the same ticket(s): show it once, under the severity.
  const allSame = g.untracked === 0 && g.items.every((i) => i.tickets.length === g.tickets.length);
  const side = allSame
    ? g.tickets.map((t) => `<div style="margin-top:6px;">${tag(t)}<div style="color:#166534;font-size:11px;margin-top:2px;">${esc(tStatus(t.status))}<br>${t.assignee ? esc(t.assignee) : "Unassigned"}</div></div>`).join("")
    : g.tickets.length
      ? `<div style="margin-top:6px;color:#b45309;font-size:11px;font-weight:600;">${g.untracked} of ${g.items.length} without ticket</div>`
      : "";
  const systems = [...new Set(g.items.map((i) => i.system))].filter((x) => !g.label.includes(x)).join(", ");
  const lines = g.items.map((i) => { const d = display(i); return (
    `<div style="margin-top:6px;padding-left:10px;border-left:3px solid ${COLOR[i.status] ?? "#e5e7eb"};">` +
    `<div style="font-size:13px;">${i.link ? `<a href="${esc(i.link)}" style="color:#111827;">${esc(d.title)}</a>` : esc(d.title)}</div>` +
    `${d.sub ? `<div style="color:#9ca3af;font-size:11px;">${esc(d.sub)}</div>` : ""}` +
    `${!allSame ? i.tickets.map(tagLine).join("") : ""}` +
    `<div style="color:#6b7280;font-size:12px;">${esc(clip(d.summary))} · since ${fmtEt(i.status_since)}` +
    `${i.ack ? `<br>Acknowledged by ${esc(i.ack.by_name)}: ${esc(i.ack.note)}` : ""}</div></div>`); }).join("");
  return `<tr><td style="${TD}width:96px;"><span style="color:${COLOR[g.status]};font-weight:700;font-size:13px;">${LABEL[g.status]}</span>${side}</td>` +
    `<td style="${TD}"><div style="font-size:14px;font-weight:700;color:#111827;">${esc(g.label)}` +
    `<span style="font-weight:400;color:#6b7280;font-size:12px;"> · ${g.items.length} alert${g.items.length > 1 ? "s" : ""}${systems ? ` · ${esc(systems)}` : ""}</span></div>${lines}</td></tr>`;
}

export async function buildDigest() {
  const s = await getState();
  const watched = s.items.filter((i) => !i.mute?.active);   // "do not monitor" rules in effect
  const open = watched
    .filter((i) => i.status !== "ok")
    .sort((a, b) => SEVERITY[b.status] - SEVERITY[a.status] || a.client.localeCompare(b.client));
  const active = open.filter((i) => !i.ack);
  const acked = open.filter((i) => i.ack);
  const groups = digestGroups(active);
  const ackedGroups = digestGroups(acked);
  const badCollectors = s.collectors.filter((c) => c.health !== "ok" && c.health !== "off");
  const count = (st: string) => groups.filter((g) => g.status === st).length;
  const okCount = watched.length - open.length;
  const untracked = groups.reduce((n, g) => n + g.untracked, 0);
  const shown = groups.reduce((n, g) => n + g.items.length, 0);

  const subject = active.length === 0 && badCollectors.length === 0
    ? `AMS morning check: all clear (${s.items.length} checks)`
    : `AMS morning check: ${count("crit")} critical, ${count("warn")} warning, ${count("unknown")} no data`;

  const table = (gs: DigestGroup[]) =>
    `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">${gs.map(groupHtml).join("")}</table>`;

  let body = `<p style="font-size:14px;color:#111827;">${okCount} of ${s.items.length} checks are OK.</p>`;
  if (groups.length) {
    body += `<h3 style="font-size:15px;margin:18px 0 2px;">Needs attention (${groups.length})</h3>` +
      `<p style="margin:0 0 8px;color:#6b7280;font-size:12px;">${shown} alert${shown > 1 ? "s" : ""} grouped by site/device. ` +
      `${untracked ? `${untracked} without an open ticket; ticketed alerts carry a green tag.` : "Every alert has an open ticket."}</p>${table(groups)}`;
  } else body += `<p style="font-size:14px;color:#16a34a;font-weight:600;">Nothing needs attention.</p>`;
  if (badCollectors.length) {
    body += `<h3 style="font-size:15px;margin:18px 0 6px;">Sources not reporting</h3><ul style="font-size:13px;">` +
      badCollectors.map((c) => `<li>${esc(c.label)}: ${c.health}${c.last_error ? `, ${esc(c.last_error)}` : ""}</li>`).join("") + "</ul>";
  }
  if (ackedGroups.length) body += `<h3 style="font-size:15px;margin:18px 0 6px;color:#6b7280;">Acknowledged (${ackedGroups.length})</h3>${table(ackedGroups)}`;
  body += `<p style="margin-top:20px;"><a href="${config.publicBaseUrl}" style="background:#ea580c;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-size:14px;">Open AMS</a></p>`;

  const html =
    `<div style="background:#f4f5f7;padding:24px 10px;"><div style="max-width:720px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:10px;font-family:Inter,Segoe UI,Arial,sans-serif;overflow:hidden;">` +
    `<div style="height:4px;background:#ea580c;"></div><div style="padding:22px 28px;">` +
    `<img src="cid:axuslogo" alt="Axus" width="110" style="display:block;margin-bottom:14px;">` +
    `<h2 style="margin:0 0 6px;font-size:18px;">Morning check, ${etParts().date}</h2>${body}</div></div></div>`;

  const text = [subject, "", ...groups.flatMap((g) => [
    `[${LABEL[g.status]}] ${g.label}`,
    ...g.items.map((i) => `    ${i.system} | ${display(i).title}${display(i).sub ? ` (${display(i).sub})` : ""}${i.tickets.length ? ` [${i.tickets.map((t) => `${tRef(t)} ${tStatus(t.status)}`).join(", ")}]` : ""}: ${clip(display(i).summary)}`),
  ]), "", config.publicBaseUrl].join("\n");
  return { subject, html, text };
}

export async function sendDigest(): Promise<{ sent: boolean; error?: string }> {
  if (!config.mail.host) return { sent: false, error: "SMTP not configured" };
  const d = await buildDigest();
  let logo: Buffer | null = null;
  try { logo = readFileSync(join(process.cwd(), "assets", "axus-logo.png")); } catch { /* optional */ }
  const t = nodemailer.createTransport({
    host: config.mail.host, port: config.mail.port, secure: false,
    auth: config.mail.user ? { user: config.mail.user, pass: config.mail.pass } : undefined,
  });
  try {
    await t.sendMail({
      from: config.mail.from,
      sender: config.mail.sender,
      envelope: { from: config.mail.sender, to: config.mail.digestTo },
      to: config.mail.digestTo.join(", "),
      subject: d.subject,
      html: d.html,
      text: d.text,
      attachments: logo ? [{ filename: "axus-logo.png", content: logo, cid: "axuslogo", contentDisposition: "inline" }] : [],
    });
    return { sent: true };
  } catch (e) {
    return { sent: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// Checks once a minute; the kv row makes it once per day across restarts.
export function startDigestScheduler(): void {
  setInterval(async () => {
    const { date, time } = etParts();
    if (time < config.mail.digestAt) return;
    try {
      const r = await pool.query("select v from kv where k = 'digest_date'");
      if (r.rows[0]?.v === date) return;
      await pool.query(
        "insert into kv (k, v) values ('digest_date', $1) on conflict (k) do update set v = excluded.v",
        [date],
      );
      // Catch up after a short outage, but a restart late in the day shouldn't send one.
      const [h, m] = config.mail.digestAt.split(":").map(Number);
      const [nh, nm] = time.split(":").map(Number);
      if (nh * 60 + nm - (h * 60 + m) > 180) {
        console.log(`[digest] ${date}: skipped, started after the send window`);
        return;
      }
      const res = await sendDigest();
      console.log(`[digest] ${date}: ${res.sent ? "sent" : `NOT sent: ${res.error}`}`);
      await pruneHistory();
    } catch (e) {
      console.error("[digest]", e);
    }
  }, 60_000);
}
