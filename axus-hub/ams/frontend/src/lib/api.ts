export type Status = "ok" | "warn" | "crit" | "unknown";

export interface Ack { note: string; by_name: string; by_email: string; at: string }

export interface Item {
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
  detail: Record<string, unknown> | null;
  first_seen: string;
  status_since: string;
  last_seen: string;
  ack: Ack | null;
  mute: { id: number; pattern: string; note: string; rule: string; active: boolean } | null;
  tickets: TicketRef[];
  // Back to OK after a problem while its ticket is still open (tickets = that ticket).
  recovered: { at: string; from: Status } | null;
}

export interface TicketRef { asd_id: number; reference: string; title: string; status: string; assignee: string | null; created_at: string }

export interface Mute {
  id: number; pattern: string; note: string; mode: "always" | "hours";
  start_hm: string | null; end_hm: string | null; weekdays_only: boolean;
  by_name: string; at: string; rule: string; active: boolean; matches: number;
}
export interface MuteInput { pattern: string; note: string; mode: "always" | "hours"; start_hm?: string; end_hm?: string; weekdays_only?: boolean }

export interface Collector {
  name: string;
  label: string;
  kind: "pull" | "push";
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

export interface State { generated_at: string; collectors: Collector[]; items: Item[]; mutes: Mute[]; asd_error: string | null }
export interface Me { email: string; name: string }
export interface ItemEvent { at: string; old_status: string | null; new_status: string; summary: string }

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  if (!r.ok) {
    let msg = `HTTP ${r.status}`;
    try { msg = (await r.json()).error ?? msg; } catch { /* not json */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

export const api = {
  me: () => call<Me>("GET", "/api/me"),
  state: () => call<State>("GET", "/api/state"),
  events: (id: string) => call<{ events: ItemEvent[] }>("GET", `/api/items/${encodeURIComponent(id)}/events`),
  ack: (id: string, note: string) => call("POST", `/api/items/${encodeURIComponent(id)}/ack`, { note }),
  unack: (id: string) => call("DELETE", `/api/items/${encodeURIComponent(id)}/ack`),
  mute: (m: MuteInput) => call("POST", "/api/mutes", m),
  unmute: (id: number) => call("DELETE", `/api/mutes/${id}`),
  runCollector: (name: string) => call("POST", `/api/collectors/${name}/run`),
  sendDigest: () => call<{ sent: boolean; error?: string }>("POST", "/api/digest/send"),
};

export const SEVERITY: Record<Status, number> = { ok: 0, unknown: 1, warn: 2, crit: 3 };

export const STATUS_LABEL: Record<Status, string> = { ok: "OK", warn: "Warning", crit: "Critical", unknown: "No data" };

export const CATEGORY_LABEL: Record<string, string> = {
  network: "Network",
  backups: "Backups",
  cloud: "Cloud",
  phones: "Phones",
  apps: "Apps & sites",
  monitoring: "Monitoring",
};
