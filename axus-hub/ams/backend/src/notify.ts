// Day alerts: push NEW problems to Andy's phone through the Axus ntfy server, so the
// raw alert emails can stay auto-read. Andy (12/23): ntfy push, critical AND warnings,
// 24/7.
//
// One push per issue GROUP (same grouping as the dashboard: "PCHG-CHA", "ARMS · Veeam
// VSPC"), never per sensor. Muted and acknowledged items never alert. To skip flapping,
// an item must stay bad for a while first (crit 3 min, warn 10 min), and a group is
// reported recovered only after 5 quiet minutes. A group that gets worse (warn → crit)
// pushes again; more items joining a group already reported do not.
import { config } from "./config.js";
import { pool } from "./db.js";
import { groupItems } from "./group.js";
import { getState, type ItemState } from "./store.js";
import type { Status } from "./types.js";

const MIN = 60_000;
export const HOLD: Record<string, number> = { crit: 3 * MIN, warn: 10 * MIN };
const RECOVER_AFTER = 5 * MIN;
const MAX_PUSHES = 6; // more new groups than this in one pass → one summary push

export interface Open { key: string; label: string; status: Status; sent_at: string; clear_since: string | null }
export interface Push { title: string; body: string; priority: number; tags: string; key: string }
export interface Plan { pushes: Push[]; upsert: Open[]; remove: string[] }

type It = Pick<ItemState, "id" | "name" | "client" | "system" | "status" | "summary" | "status_since" | "ack" | "mute">;

export function alertable(i: It, now: number): boolean {
  if (i.status !== "crit" && i.status !== "warn") return false;
  if (i.ack || i.mute?.active) return false;
  return now - Date.parse(i.status_since) >= HOLD[i.status];
}

const icon = (s: Status) => (s === "crit" ? "rotating_light" : "warning");

function lines(items: It[]): string {
  const sorted = [...items].sort((a, b) => (a.status === b.status ? 0 : a.status === "crit" ? -1 : 1));
  const out = sorted.slice(0, 4).map((i) => `${i.status === "crit" ? "●" : "○"} ${i.name}: ${i.summary}`.slice(0, 220));
  if (sorted.length > 4) out.push(`+${sorted.length - 4} more`);
  return out.join("\n");
}

// Pure: what to send given the current items and the groups already reported.
export function plan(items: It[], open: Open[], now: number, collectorAlerts: Array<{ key: string; label: string; text: string }> = []): Plan {
  const iso = new Date(now).toISOString();
  const pushes: Push[] = [];
  const upsert: Open[] = [];
  const remove: string[] = [];
  const openBy = new Map(open.map((o) => [o.key, o]));
  const fresh: Push[] = [];

  const groups = groupItems(items.filter((i) => alertable(i, now)));
  const live = new Set<string>();
  for (const g of groups) {
    live.add(g.key);
    const status: Status = g.items.some((i) => i.status === "crit") ? "crit" : "warn";
    const o = openBy.get(g.key);
    const n = g.items.length;
    const title = `${status === "crit" ? "DOWN" : "Warning"}: ${g.info.label}${n > 1 ? ` (${n} issues)` : ""}`;
    if (!o) {
      fresh.push({ key: g.key, title, body: lines(g.items), priority: status === "crit" ? 4 : 3, tags: icon(status) });
      upsert.push({ key: g.key, label: g.info.label, status, sent_at: iso, clear_since: null });
    } else if (status === "crit" && o.status === "warn") {
      pushes.push({ key: g.key, title: `Worse: ${g.info.label}`, body: lines(g.items), priority: 4, tags: icon("crit") });
      upsert.push({ ...o, status, sent_at: iso, clear_since: null });
    } else if (o.clear_since) {
      upsert.push({ ...o, clear_since: null }); // flapped back before recovery was announced
    }
  }

  for (const c of collectorAlerts) {
    live.add(c.key);
    if (!openBy.has(c.key)) {
      fresh.push({ key: c.key, title: `AMS lost a source: ${c.label}`, body: c.text, priority: 4, tags: "electric_plug" });
      upsert.push({ key: c.key, label: c.label, status: "crit", sent_at: iso, clear_since: null });
    }
  }

  if (fresh.length > MAX_PUSHES) {
    pushes.push({
      key: "summary", title: `${fresh.length} new issues`, priority: 4, tags: "rotating_light",
      body: fresh.map((p) => p.title).slice(0, 12).join("\n") + (fresh.length > 12 ? `\n+${fresh.length - 12} more` : ""),
    });
  } else pushes.push(...fresh);

  // A source that stopped reporting turns its items "unknown": that's not a recovery.
  for (const g of groupItems(items.filter((i) => i.status === "unknown"))) live.add(g.key);

  // Groups no longer bad. Recovered = every item OK again (not just acked/muted).
  for (const o of open) {
    if (live.has(o.key)) continue;
    if (!o.clear_since) { upsert.push({ ...o, clear_since: iso }); continue; }
    if (now - Date.parse(o.clear_since) < RECOVER_AFTER) continue;
    remove.push(o.key);
    const members = o.key.startsWith("collector:") ? [] : groupItems(items).find((g) => g.key === o.key)?.items ?? [];
    const silenced = members.some((i) => i.status !== "ok" && (i.ack || i.mute?.active));
    if (!silenced) pushes.push({ key: o.key, title: `Recovered: ${o.label}`, body: o.key.startsWith("collector:") ? "Reporting again." : "All clear.", priority: 2, tags: "white_check_mark" });
  }
  return { pushes, upsert, remove };
}

async function send(p: Push): Promise<void> {
  const r = await fetch(`${config.ntfy.url}/${config.ntfy.topic}`, {
    method: "POST",
    headers: { Title: p.title, Priority: String(p.priority), Tags: p.tags, Click: config.publicBaseUrl },
    body: p.body,
  });
  if (!r.ok) throw new Error(`ntfy HTTP ${r.status}`);
}

let busy = false;
export async function notifyPass(now = Date.now()): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const st = await getState();
    // A source is lost when stale, or failing for 15+ minutes.
    const cols = st.collectors
      .filter((c) => c.health === "stale" || (c.health === "failing" && !!c.last_ok && now - Date.parse(c.last_ok) > 15 * MIN))
      .map((c) => ({ key: `collector:${c.name}`, label: c.label, text: c.health === "stale" ? `No data since ${c.last_ok}` : `Failing: ${c.last_error ?? ""}` }));
    const open = (await pool.query<Open>("select key, label, status, sent_at, clear_since from notify_open")).rows
      .map((o) => ({ ...o, sent_at: new Date(o.sent_at).toISOString(), clear_since: o.clear_since ? new Date(o.clear_since).toISOString() : null }));
    const p = plan(st.items, open, now, cols);

    // First run ever: adopt what is already broken without pushing a flood.
    const init = await pool.query("select 1 from kv where k = 'notify_init'");
    if (!init.rowCount) {
      p.pushes = [];
      await pool.query("insert into kv (k, v) values ('notify_init', $1)", [new Date(now).toISOString()]);
    }

    // If ntfy is down, record nothing: the whole pass is retried next minute.
    for (const push of p.pushes) await send(push);
    for (const o of p.upsert) {
      await pool.query(
        `insert into notify_open (key, label, status, sent_at, clear_since) values ($1,$2,$3,$4,$5)
         on conflict (key) do update set label = excluded.label, status = excluded.status, sent_at = excluded.sent_at, clear_since = excluded.clear_since`,
        [o.key, o.label, o.status, o.sent_at, o.clear_since],
      );
    }
    if (p.remove.length) await pool.query("delete from notify_open where key = any($1)", [p.remove]);
  } catch (e) {
    console.error("[notify]", e instanceof Error ? e.message : e);
  } finally {
    busy = false;
  }
}

export function startNotifier(): void {
  if (!config.ntfy.topic) return console.warn("[notify] AMS_NTFY_TOPIC not set, day alerts off");
  setTimeout(() => {
    void notifyPass();
    setInterval(() => void notifyPass(), MIN);
  }, 90_000); // let the collectors report first after a restart
}
