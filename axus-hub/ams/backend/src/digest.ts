// Morning digest: one email a day at AMS_DIGEST_AT (ET) with every open issue.
import nodemailer from "nodemailer";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import { pool } from "./db.js";
import { getState, pruneHistory, type ItemState } from "./store.js";
import { SEVERITY } from "./types.js";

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

export async function buildDigest() {
  const s = await getState();
  const watched = s.items.filter((i) => !i.mute?.active);   // "do not monitor" rules in effect
  const open = watched
    .filter((i) => i.status !== "ok")
    .sort((a, b) => SEVERITY[b.status] - SEVERITY[a.status] || a.client.localeCompare(b.client));
  const active = open.filter((i) => !i.ack);
  const acked = open.filter((i) => i.ack);
  const badCollectors = s.collectors.filter((c) => c.health !== "ok" && c.health !== "off");
  const count = (st: string) => active.filter((i) => i.status === st).length;
  const okCount = watched.length - open.length;

  const subject = active.length === 0 && badCollectors.length === 0
    ? `AMS morning check: all clear (${s.items.length} checks)`
    : `AMS morning check: ${count("crit")} critical, ${count("warn")} warning, ${count("unknown")} no data`;

  const row = (i: ItemState) =>
    `<tr><td style="padding:6px 8px;border-top:1px solid #eee;"><span style="color:${COLOR[i.status]};font-weight:600;">${LABEL[i.status]}</span></td>` +
    `<td style="padding:6px 8px;border-top:1px solid #eee;">${esc(i.client)}</td>` +
    `<td style="padding:6px 8px;border-top:1px solid #eee;">${esc(i.system)}</td>` +
    `<td style="padding:6px 8px;border-top:1px solid #eee;">${i.link ? `<a href="${esc(i.link)}" style="color:#111827;">${esc(i.name)}</a>` : esc(i.name)}` +
    `<div style="color:#6b7280;font-size:12px;">${esc(i.summary)}<br>Since ${fmtEt(i.status_since)}${i.tickets.length ? ` · Ticket ${esc(i.tickets.map((t) => t.reference || `#${t.asd_id}`).join(", "))}` : ""}${i.ack ? `<br>Acknowledged by ${esc(i.ack.by_name)}: ${esc(i.ack.note)}` : ""}</div></td></tr>`;
  const table = (list: ItemState[]) =>
    `<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;">${list.map(row).join("")}</table>`;

  let body = `<p style="font-size:14px;color:#111827;">${okCount} of ${s.items.length} checks are OK.</p>`;
  if (active.length) body += `<h3 style="font-size:15px;margin:18px 0 6px;">Needs attention (${active.length})</h3>${table(active)}`;
  else body += `<p style="font-size:14px;color:#16a34a;font-weight:600;">Nothing needs attention.</p>`;
  if (badCollectors.length) {
    body += `<h3 style="font-size:15px;margin:18px 0 6px;">Sources not reporting</h3><ul style="font-size:13px;">` +
      badCollectors.map((c) => `<li>${esc(c.label)}: ${c.health}${c.last_error ? `, ${esc(c.last_error)}` : ""}</li>`).join("") + "</ul>";
  }
  if (acked.length) body += `<h3 style="font-size:15px;margin:18px 0 6px;color:#6b7280;">Acknowledged (${acked.length})</h3>${table(acked)}`;
  body += `<p style="margin-top:20px;"><a href="${config.publicBaseUrl}" style="background:#ea580c;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-size:14px;">Open AMS</a></p>`;

  const html =
    `<div style="background:#f4f5f7;padding:24px 10px;"><div style="max-width:720px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:10px;font-family:Inter,Segoe UI,Arial,sans-serif;overflow:hidden;">` +
    `<div style="height:4px;background:#ea580c;"></div><div style="padding:22px 28px;">` +
    `<img src="cid:axuslogo" alt="Axus" width="110" style="display:block;margin-bottom:14px;">` +
    `<h2 style="margin:0 0 6px;font-size:18px;">Morning check, ${etParts().date}</h2>${body}</div></div></div>`;

  const text = [subject, "", ...active.map((i) => `[${LABEL[i.status]}] ${i.client} | ${i.system} | ${i.name}: ${i.summary}`), "", config.publicBaseUrl].join("\n");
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
