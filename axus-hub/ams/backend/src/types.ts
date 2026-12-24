export type Status = "ok" | "warn" | "crit" | "unknown";
export type Category = "network" | "backups" | "cloud" | "phones" | "apps" | "monitoring";

// What a collector produces for each monitored thing.
export interface ItemInput {
  key: string; // unique within the collector
  client: string;
  category: Category;
  system: string;
  name: string;
  status: Status;
  summary: string;
  link?: string | null;
  detail?: Record<string, unknown> | null;
  // When the source says the current status began (e.g. offline since). Optional.
  since?: string | null;
}

export const SEVERITY: Record<Status, number> = { ok: 0, unknown: 1, warn: 2, crit: 3 };

export function worst(a: Status, b: Status): Status {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}
