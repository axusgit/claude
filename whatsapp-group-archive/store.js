// Append-only store: data/messages.jsonl (one message per line, sort by "t")
// plus data/status.json (count, oldest, newest). No WhatsApp code in here.
import fs from "fs";
import path from "path";
import { normalizeMessageContent, getContentType } from "baileys";

const iso = (t) => (t ? new Date(t * 1000).toISOString() : null);
const num = (x) => Number(x && x.toNumber ? x.toNumber() : x || 0);

export function describe(m) {
  const c = normalizeMessageContent(m.message);
  const kind = c && getContentType(c);
  if (!kind || kind === "protocolMessage" || kind === "senderKeyDistributionMessage") return null;
  const v = c[kind];
  const poll = v && v.options && [v.name, ...v.options.map((o) => "- " + o.optionName)].join("\n");
  const body = typeof v === "string" ? v
    : v.text || v.caption || poll || v.name || v.displayName || v.title || v.fileName
      || (v.degreesLatitude ? `${v.degreesLatitude},${v.degreesLongitude}` : "");
  return {
    type: kind.replace(/Message$/, ""), body: String(body || ""),
    replyTo: (v.contextInfo && v.contextInfo.stanzaId) || (kind === "reactionMessage" && v.key && v.key.id) || undefined,
  };
}

export class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, "messages.jsonl");
    this.statusFile = path.join(dir, "status.json");
    this.dir = dir; this.seen = new Set(); this.oldest = null; this.newest = null; this.extra = {};
    try { this.extra = JSON.parse(fs.readFileSync(this.statusFile, "utf8")).extra || {}; } catch {}
    if (fs.existsSync(this.file)) {
      const old = fs.readFileSync(this.file, "utf8");
      for (const l of old.split("\n")) { try { if (l) this.track(JSON.parse(l)); } catch {} }
      if (old && !old.endsWith("\n")) fs.appendFileSync(this.file, "\n"); // torn last line
    }
  }
  track(r) {
    this.seen.add(r.id);
    if (!this.oldest || r.t < this.oldest.t) this.oldest = { t: r.t, id: r.id, fromMe: r.fromMe };
    if (!this.newest || r.t > this.newest.t) this.newest = { t: r.t };
  }
  save(msgs, groupId, source) {
    const rows = [];
    const batch = new Set();
    for (const m of msgs) {
      if (!m || !m.key || m.key.remoteJid !== groupId || !m.key.id) continue; // ONLY this group
      if (this.seen.has(m.key.id) || batch.has(m.key.id)) continue;
      const d = describe(m), t = num(m.messageTimestamp);
      if (!d || !t) continue;
      batch.add(m.key.id);
      rows.push({ id: m.key.id, t, time: iso(t), fromMe: !!m.key.fromMe,
        author: m.key.participant || m.participant || null, name: m.pushName || null, ...d, source });
    }
    if (rows.length) {
      fs.appendFileSync(this.file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
      rows.forEach((r) => this.track(r));
      this.writeStatus();
    }
    return rows.length;
  }
  writeStatus(extra) {
    Object.assign(this.extra, extra);
    fs.writeFileSync(this.statusFile, JSON.stringify({ count: this.seen.size, oldest: iso(this.oldest?.t),
      newest: iso(this.newest?.t), extra: this.extra }, null, 2), { mode: 0o600 });
  }
  range() { return `${this.seen.size} messages, oldest ${iso(this.oldest?.t)}, newest ${iso(this.newest?.t)}`; }
}
