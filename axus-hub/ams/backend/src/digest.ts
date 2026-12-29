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
const TD = "padding:16px 10px;border-top:1px solid #e5e7eb;vertical-align:top;";
const clip = (s: string, n = 180) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const tStatus = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
const tRef = (t: Ticket) => t.reference || `#${t.asd_id}`;
const ASD_OPEN = "https://service.axustechnologies.com/staff?open=";

export interface DigestGroup { label: string; status: string; items: ItemState[]; tickets: Ticket[]; untracked: number }

// Ticket number as a green tag right before the alert it belongs to; status/assignee on hover.
const tag = (t: Ticket) =>
  `<a href="${ASD_OPEN}${t.asd_id}" title="${esc(`${tStatus(t.status)} · ${t.assignee ?? "Unassigned"}`)}" style="display:inline-block;background:#dcfce7;color:#166534;border:1px solid #86efac;border-radius:10px;padding:0 6px;margin-right:4px;font-size:11px;font-weight:600;text-decoration:none;white-space:nowrap;">${esc(tRef(t))}</a>&nbsp;&nbsp;&nbsp;`;

// Veeam reports one problem twice: the job ("HOST › JOB") and an alarm ("Backup agent job
// state: JOB"). The email shows it once, on the job line, with the tickets of both.
export function mergeVeeamDupes(list: ItemState[]): ItemState[] {
  const veeam = (i: ItemState) => i.system.startsWith("Veeam");
  const jobs = new Map<string, ItemState>();
  const copies = list.map((i) => ({ ...i, tickets: [...i.tickets] }));
  for (const i of copies) if (veeam(i) && i.name.includes(" › ")) jobs.set(`${i.client}|${i.name.split(" › ").pop()}`, i);
  const merged = copies.filter((i) => {
    if (!veeam(i) || i.name.includes(" › ")) return true;
    const m = /^[^:]+:\s+(\S+)$/.exec(i.name);
    const job = m ? jobs.get(`${i.client}|${m[1]}`) : undefined;
    if (!job) return true;
    for (const t of i.tickets) if (!job.tickets.some((x) => x.asd_id === t.asd_id)) job.tickets.push(t);
    if (SEVERITY[i.status] > SEVERITY[job.status]) job.status = i.status;
    return false;
  });
  // Same machine, same cause on several jobs (Dentrix: weekday + Sunday job both fail the SQL
  // log truncation) → one line listing the jobs.
  const out: ItemState[] = [];
  const byCause = new Map<string, ItemState>();
  for (const i of merged) {
    const parts = i.name.split(" › ");
    if (!veeam(i) || parts.length !== 2) { out.push(i); continue; }
    const k = `${i.client}|${parts[0]}|${display(i).summary}`;
    const first = byCause.get(k);
    if (!first) { byCause.set(k, i); out.push(i); continue; }
    first.name = `${first.name}, ${parts[1]}`;
    for (const t of i.tickets) if (!first.tickets.some((x) => x.asd_id === t.asd_id)) first.tickets.push(t);
    if (SEVERITY[i.status] > SEVERITY[first.status]) first.status = i.status;
    if (i.status_since < first.status_since) first.status_since = i.status_since;
  }
  return out;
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
    if (parts.length === 2) return { title: parts[0], sub: `${parts[1].includes(", ") ? "Backup jobs" : "Backup job"} ${parts[1]}`, summary };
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

// Alerts of a group by the exact set of tickets they belong to, in first-seen order.
export function ticketClusters(items: ItemState[]): Array<{ tickets: Ticket[]; items: ItemState[] }> {
  const out: Array<{ tickets: Ticket[]; items: ItemState[] }> = [];
  const byKey = new Map<string, { tickets: Ticket[]; items: ItemState[] }>();
  for (const i of items) {
    const k = i.tickets.map((t) => t.asd_id).sort((x, y) => x - y).join(",");
    let c = k ? byKey.get(k) : undefined;
    if (!c) { c = { tickets: i.tickets, items: [] }; out.push(c); if (k) byKey.set(k, c); }
    c.items.push(i);
  }
  return out;
}

function groupHtml(g: DigestGroup): string {
  const side = g.tickets.length && g.untracked
    ? `<div style="margin-top:6px;color:#b45309;font-size:11px;font-weight:600;">${g.untracked} of ${g.items.length} without ticket</div>`
    : "";
  const systems = [...new Set(g.items.map((i) => i.system))].filter((x) => !g.label.includes(x)).join(", ");
  const line = (i: ItemState, withTags: boolean, top: number) => { const d = display(i); return (
    `<div style="margin-top:${top}px;padding-left:10px;border-left:3px solid ${COLOR[i.status] ?? "#e5e7eb"};">` +
    `<div style="font-size:13px;">${withTags ? i.tickets.map(tag).join("") : ""}${i.link ? `<a href="${esc(i.link)}" style="color:#111827;">${esc(d.title)}</a>` : esc(d.title)}</div>` +
    `${d.sub ? `<div style="color:#9ca3af;font-size:11px;">${esc(d.sub)}</div>` : ""}` +
    `<div style="color:#6b7280;font-size:12px;">${esc(clip(d.summary))} · since ${fmtEt(i.status_since)}` +
    `${i.ack ? `<br>Acknowledged by ${esc(i.ack.by_name)}: ${esc(i.ack.note)}` : ""}</div></div>`); };
  // Alerts under the same ticket(s) sit in one box with the number shown once on top.
  const lines = ticketClusters(g.items).map((c) =>
    c.tickets.length && c.items.length > 1
      ? `<div style="margin-top:12px;border:1px solid #bbf7d0;background:#f0fdf4;border-radius:8px;padding:8px 10px 10px;">` +
        `<div style="font-size:12px;color:#166534;">${c.tickets.map(tag).join("")}${c.items.length} alerts under this ticket</div>` +
        c.items.map((i, n) => line(i, false, n ? 10 : 8)).join("") + `</div>`
      : c.items.map((i) => line(i, true, 12)).join("")).join("");
  return `<tr><td style="${TD}width:96px;"><span style="color:${COLOR[g.status]};font-weight:700;font-size:13px;">${LABEL[g.status]}</span>${side}</td>` +
    `<td style="${TD}"><div style="font-size:14px;font-weight:700;color:#111827;">${esc(g.label)}` +
    `<span style="font-weight:400;color:#6b7280;font-size:12px;"> · ${g.items.length} alert${g.items.length > 1 ? "s" : ""}${systems ? ` · ${esc(systems)}` : ""}</span></div>${lines}</td></tr>`;
}

// Alerts that went back to OK while their ticket is still open: one box per ticket, so the
// reader can update or close it.
export function recoveredHtml(items: ItemState[]): string {
  return ticketClusters(items).map((c) =>
    `<div style="margin-top:12px;border:1px solid #bbf7d0;background:#f0fdf4;border-radius:8px;padding:8px 10px 10px;">` +
    `<div style="font-size:12px;color:#166534;">${c.tickets.map(tag).join("")}${esc(c.tickets[0]?.title ?? "")}` +
    ` · ${esc(tStatus(c.tickets[0]?.status ?? ""))} · ${esc(c.tickets[0]?.assignee ?? "Unassigned")}</div>` +
    c.items.map((i, n) => `<div style="margin-top:${n ? 10 : 8}px;padding-left:10px;border-left:3px solid #16a34a;">` +
      `<div style="font-size:13px;">${i.link ? `<a href="${esc(i.link)}" style="color:#111827;">${esc(display(i).title)}</a>` : esc(display(i).title)}</div>` +
      `<div style="color:#6b7280;font-size:12px;">Back to normal since ${fmtEt(i.recovered!.at)} (was ${LABEL[i.recovered!.from] ?? i.recovered!.from})</div></div>`).join("") +
    `</div>`).join("");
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
  const recovered = watched.filter((i) => i.status === "ok" && i.recovered && i.tickets.length);
  const ipChanges = (await pool.query<{ at: Date; client: string; device: string; old_ip: string; new_ip: string; ok: boolean; error: string | null }>(
    "select at, client, device, old_ip, new_ip, ok, error from wan_ip_change where at > now() - interval '24 hours' order by at",
  ).catch(() => ({ rows: [] }))).rows;
  const badCollectors = s.collectors.filter((c) => c.health !== "ok" && c.health !== "off");
  const count = (st: string) => groups.filter((g) => g.status === st).length;
  const okCount = watched.length - open.length;
  const untracked = groups.reduce((n, g) => n + g.untracked, 0);
  const shown = groups.reduce((n, g) => n + g.items.length, 0);

  const subject = active.length === 0 && badCollectors.length === 0 && recovered.length === 0
    ? `AMS morning check: all clear (${s.items.length} checks)`
    : `AMS morning check: ${count("crit")} critical, ${count("warn")} warning, ${count("unknown")} no data`;

  const table = (gs: DigestGroup[]) =>
    `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;">${gs.map(groupHtml).join("")}</table>`;

  let body = `<p style="font-size:14px;color:#111827;">${okCount} of ${s.items.length} checks are OK.</p>`;
  if (groups.length) {
    body += `<h3 style="font-size:15px;margin:18px 0 2px;">Needs attention (${groups.length})</h3>` +
      `<p style="margin:0 0 8px;color:#6b7280;font-size:12px;">${shown} alert${shown > 1 ? "s" : ""} grouped by site/device. ` +
      `${untracked ? `${untracked} without an open ticket; the ticket number is shown before each alert that has one.` : "Every alert has an open ticket."}</p>${table(groups)}`;
  } else body += `<p style="font-size:14px;color:#16a34a;font-weight:600;">Nothing needs attention.</p>`;
  if (recovered.length) {
    const n = ticketClusters(recovered).length;
    body += `<h3 style="font-size:15px;margin:18px 0 2px;">Back to normal, ticket still open (${n})</h3>` +
      `<p style="margin:0 0 4px;color:#6b7280;font-size:12px;">These alerts recovered; update or close the ticket.</p>${recoveredHtml(recovered)}`;
  }
  if (ipChanges.length) {
    body += `<h3 style="font-size:15px;margin:18px 0 2px;">Public IP changes, last 24 hours (${ipChanges.length})</h3>` +
      `<p style="margin:0 0 6px;color:#6b7280;font-size:12px;">DHCP WANs that came back on a new address (from Meraki). Update anything else that uses the old IP (VPN peers, allow lists, DNS).</p><ul style="font-size:13px;margin:0;">` +
      ipChanges.map((c) => `<li>${esc(c.device)}: ${esc(c.old_ip)} &rarr; <b>${esc(c.new_ip)}</b> · ${fmtEt(c.at.toISOString())} · ` +
        `${c.ok ? "PRTG updated" : `<span style="color:#b45309;">PRTG NOT updated: ${esc(c.error ?? "")}</span>`}</li>`).join("") + "</ul>";
  }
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
    ...ticketClusters(g.items).flatMap((c) => {
      const row = (i: ItemState, pad: string) => `${pad}${display(i).title}${display(i).sub ? ` (${display(i).sub})` : ""} | ${i.system}: ${clip(display(i).summary)}`;
      if (!c.tickets.length) return c.items.map((i) => row(i, "    "));
      const ref = c.tickets.map(tRef).join(", ");
      return c.items.length > 1 ? [`    ${ref}:`, ...c.items.map((i) => row(i, "      "))] : [row(c.items[0], `    ${ref} `)];
    }),
  ]), ...(recovered.length ? ["", "Back to normal, ticket still open:", ...ticketClusters(recovered).flatMap((c) => [
    `    ${c.tickets.map(tRef).join(", ")} ${c.tickets[0]?.title ?? ""}`,
    ...c.items.map((i) => `      ${display(i).title}: back to normal since ${fmtEt(i.recovered!.at)}`),
  ])] : []), ...(ipChanges.length ? ["", "Public IP changes, last 24 hours:", ...ipChanges.map((c) =>
    `    ${c.device}: ${c.old_ip} -> ${c.new_ip} (${c.ok ? "PRTG updated" : `PRTG NOT updated: ${c.error}`})`)] : []), "", config.publicBaseUrl].join("\n");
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
