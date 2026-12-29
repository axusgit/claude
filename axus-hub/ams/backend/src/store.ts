// Applying collector snapshots and reading the current state.
import { describeMute, matchMute, muteInEffect, type MuteRule } from "./mutes.js";
import { pool } from "./db.js";
import { openTickets, relatedTickets } from "./asd.js";
import { inScope } from "./scope.js";
import { SEVERITY, type ItemInput, type Status } from "./types.js";

export interface CollectorDef {
  name: string;
  label: string;
  kind: "pull" | "push";
  expectedSec: number;
  setupNote?: string; // what's missing when it isn't configured yet
}

export async function registerCollector(c: CollectorDef, enabled = true): Promise<void> {
  await pool.query(
    `insert into collector (name, label, kind, expected_sec, enabled, setup_note) values ($1,$2,$3,$4,$5,$6)
     on conflict (name) do update set label = excluded.label, kind = excluded.kind,
       expected_sec = excluded.expected_sec, enabled = excluded.enabled, setup_note = excluded.setup_note`,
    [c.name, c.label, c.kind, c.expectedSec, enabled, enabled ? null : c.setupNote ?? "Not configured"],
  );
}

// A collector run produces the FULL set of items it knows about. Items it no
// longer reports are removed (a deleted sensor shouldn't haunt the dashboard).
export async function applySnapshot(
  collector: string,
  items: ItemInput[],
  note?: string,
): Promise<{ changed: number; removed: number }> {
  const client = await pool.connect();
  let changed = 0;
  let removed = 0;
  try {
    await client.query("begin");
    const prev = await client.query<{ id: string; status: Status }>(
      "select id, status from item where collector = $1",
      [collector],
    );
    const prevMap = new Map(prev.rows.map((r) => [r.id, r.status]));
    const acks = await client.query<{ item_id: string; status: Status }>(
      "select a.item_id, a.status from ack a join item i on i.id = a.item_id where i.collector = $1",
      [collector],
    );
    const ackMap = new Map(acks.rows.map((r) => [r.item_id, r.status]));
    const seen = new Set<string>();

    for (const it of items) {
      if (!inScope(it)) continue; // not under contract (scope.ts): removed below if it was stored
      const id = `${collector}:${it.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const old = prevMap.get(id);
      await client.query(
        `insert into item (id, collector, client, category, system, name, status, summary, link, detail, status_since)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, coalesce($11::timestamptz, now()))
         on conflict (id) do update set
           client = excluded.client, category = excluded.category, system = excluded.system,
           name = excluded.name, summary = excluded.summary, link = excluded.link,
           detail = excluded.detail, last_seen = now(),
           status_since = case when item.status = excluded.status
                                 then least(item.status_since, coalesce($11::timestamptz, item.status_since))
                               else coalesce($11::timestamptz, now()) end,
           status = excluded.status`,
        [id, collector, it.client, it.category, it.system, it.name, it.status, it.summary.slice(0, 1000),
          it.link ?? null, it.detail ? JSON.stringify(it.detail) : null, validSince(it.since)],
      );
      if (old !== it.status) {
        changed++;
        await client.query(
          "insert into item_event (item_id, old_status, new_status, summary) values ($1,$2,$3,$4)",
          [id, old ?? null, it.status, it.summary.slice(0, 500)],
        );
      }
      // An acknowledgement lasts until the item recovers or gets worse.
      const ackStatus = ackMap.get(id);
      if (ackStatus && (it.status === "ok" || SEVERITY[it.status] > SEVERITY[ackStatus])) {
        await client.query("delete from ack where item_id = $1", [id]);
      }
    }

    for (const id of prevMap.keys()) {
      if (seen.has(id)) continue;
      removed++;
      await client.query("delete from item where id = $1", [id]);
      await client.query("delete from ack where item_id = $1", [id]);
      await client.query(
        "insert into item_event (item_id, old_status, new_status, summary) values ($1,$2,'removed','No longer reported by the source')",
        [id, prevMap.get(id)],
      );
    }

    await client.query(
      `update collector set last_run = now(), last_ok = now(), item_count = $2, note = $3 where name = $1`,
      [collector, seen.size, note ?? null],
    );
    await client.query("commit");
  } catch (e) {
    await client.query("rollback");
    throw e;
  } finally {
    client.release();
  }
  return { changed, removed };
}

// Accept a source timestamp only if it parses and isn't in the future.
function validSince(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) && t <= Date.now() + 60_000 ? new Date(t).toISOString() : null;
}

export async function recordError(collector: string, err: unknown): Promise<void> {
  const msg = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  await pool.query(
    "update collector set last_run = now(), last_error = $2, last_error_at = now() where name = $1",
    [collector, msg],
  );
}

export interface CollectorState {
  name: string;
  label: string;
  kind: string;
  expected_sec: number;
  last_run: string | null;
  last_ok: string | null;
  last_error: string | null;
  last_error_at: string | null;
  item_count: number;
  note: string | null;
  enabled: boolean;
  setup_note: string | null;
  health: "ok" | "failing" | "stale" | "never" | "off";
}

// Stale = no successful report in 3 intervals (at least 10 minutes of slack).
export function collectorHealth(c: Omit<CollectorState, "health" | "enabled" | "setup_note"> & { enabled?: boolean }, now = Date.now()): CollectorState["health"] {
  if (c.enabled === false) return "off";
  if (!c.last_ok) return "never";
  const age = (now - new Date(c.last_ok).getTime()) / 1000;
  if (age > Math.max(c.expected_sec * 3, c.expected_sec + 600)) return "stale";
  if (c.last_error_at && new Date(c.last_error_at) > new Date(c.last_ok)) return "failing";
  return "ok";
}

export interface ItemState {
  id: string;
  collector: string;
  client: string;
  category: string;
  system: string;
  name: string;
  status: Status;
  raw_status: Status;
  summary: string;
  link: string | null;
  detail: unknown;
  first_seen: string;
  status_since: string;
  last_seen: string;
  ack: { note: string; by_name: string; by_email: string; at: string } | null;
  // Matching "do not monitor" rule; active = it is ignoring this item right now.
  mute: { id: number; pattern: string; note: string; rule: string; active: boolean } | null;
  // Back to OK after a problem, while a related ticket is still open (so someone updates/closes it).
  recovered: { at: string; from: string } | null;
  // Open Service Desk tickets related to this issue (asd.ts), newest first. For an OK item: only
  // tickets about the problem it just recovered from (see recovered).
  tickets: Array<{ asd_id: number; reference: string; title: string; status: string; assignee: string | null; created_at: string }>;
}

export async function getState() {
  const cols = await pool.query<Omit<CollectorState, "health">>(
    "select * from collector order by label",
  );
  const collectors: CollectorState[] = cols.rows.map((c) => ({ ...c, health: collectorHealth(c) }));
  const stale = new Map(collectors.filter((c) => c.health === "stale").map((c) => [c.name, c]));

  const rows = await pool.query(
    `select i.*, a.note as ack_note, a.by_name as ack_by_name, a.by_email as ack_by_email, a.at as ack_at
     from item i left join ack a on a.item_id = i.id`,
  );
  const mr = await pool.query<MuteRule>("select * from mute order by at");
  const asd = await openTickets();
  // Latest recovery (warn/crit -> ok) per item, last 30 days.
  const rec = await pool.query<{ item_id: string; at: Date; old_status: string }>(
    `select distinct on (item_id) item_id, at, old_status from item_event
     where new_status = 'ok' and at > now() - interval '30 days' order by item_id, at desc`,
  );
  const recovery = new Map(rec.rows.map((x) => [x.item_id, x]));
  const ticketsFor = (r: { id: string; status: string; client: string; name: string; system: string }, live: boolean) => {
    let list = relatedTickets(r, asd.tickets);
    let recovered: ItemState["recovered"] = null;
    if (r.status === "ok") {
      const x = recovery.get(r.id);
      // Only a ticket opened for this problem: created before it recovered (or within a day before it went bad).
      list = x && live && (x.old_status === "warn" || x.old_status === "crit")
        ? list.filter((t) => new Date(t.created_at) <= x.at) : [];
      if (list.length && x) recovered = { at: x.at.toISOString(), from: x.old_status };
    }
    const tickets = list
      .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
      .map((t) => ({ asd_id: t.id, reference: t.reference, title: t.title, status: t.status, assignee: t.assignee, created_at: t.created_at }));
    return { tickets, recovered };
  };
  const now = new Date();
  const mutes = mr.rows.map((m) => ({ ...m, rule: describeMute(m), active: muteInEffect(m, now), matches: 0 }));
  const items: ItemState[] = rows.rows.map((r) => {
    const st = stale.get(r.collector);
    const tk = ticketsFor(r, !st);
    const m = matchMute(r.name, mutes);
    if (m) m.matches++;
    return {
      id: r.id,
      collector: r.collector,
      client: r.client,
      category: r.category,
      system: r.system,
      name: r.name,
      status: st ? "unknown" : r.status,
      raw_status: r.status,
      summary: st ? `No data from ${st.label} since ${st.last_ok}. Last known: ${r.summary}` : r.summary,
      link: r.link,
      detail: r.detail,
      first_seen: r.first_seen,
      status_since: r.status_since,
      last_seen: r.last_seen,
      ack: r.ack_at ? { note: r.ack_note, by_name: r.ack_by_name, by_email: r.ack_by_email, at: r.ack_at } : null,
      mute: m ? { id: m.id, pattern: m.pattern, note: m.note, rule: m.rule, active: m.active } : null,
      tickets: tk.tickets,
      recovered: tk.recovered,
    };
  });
  return { generated_at: now.toISOString(), collectors, items, mutes, asd_error: asd.error };
}

export async function pruneHistory(days = 90): Promise<void> {
  await pool.query("delete from item_event where at < now() - make_interval(days => $1)", [days]);
}
