import { useState } from "react";
import { Play } from "lucide-react";
import { api, type Collector, type Item, type Status } from "@/lib/api";
import { Button, Card } from "@/components/ui";
import { Dot } from "@/components/status";
import { ago, cn, fmtEt } from "@/lib/utils";

const HEALTH: Record<Collector["health"], { label: string; status: Status }> = {
  ok: { label: "Reporting", status: "ok" },
  failing: { label: "Last run failed", status: "crit" },
  stale: { label: "Stale", status: "warn" },
  never: { label: "No data yet", status: "unknown" },
  off: { label: "Not set up yet", status: "unknown" },
};

// Systems a source feeds before it has produced any items (so a source that is
// not set up yet still shows under the right system).
const DEFAULT_SYSTEMS: Record<string, string[]> = {
  "3cx": ["3CX"],
  mail: ["3CX", "Azure Backup", "FortiGate"],
  prtg: ["PRTG"], meraki: ["Meraki"], "veeam-vspc": ["Veeam VSPC"], "veeam-vcc": ["Veeam VCC"],
  aws: ["AWS Lightsail"], azure: ["Azure"], web: ["Web"],
};

interface Sys { name: string; items: Item[]; sources: Collector[] }

// One card per monitored SYSTEM (3CX, Meraki, PRTG...), listing the sources that
// feed it: 3CX comes from the alert emails and, per PBX, the 3CX API.
export function systemsOf(collectors: Collector[], items: Item[]): Sys[] {
  const map = new Map<string, Sys>();
  const get = (name: string) => map.get(name) ?? map.set(name, { name, items: [], sources: [] }).get(name)!;
  for (const i of items) get(i.system).items.push(i);
  for (const c of collectors) {
    const fed = new Set(items.filter((i) => i.collector === c.name).map((i) => i.system));
    const names = fed.size ? [...fed] : DEFAULT_SYSTEMS[c.name] ?? [c.label];
    for (const n of names) get(n).sources.push(c);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function SystemsView({
  collectors, items, onPick, onChanged,
}: {
  collectors: Collector[];
  items: Item[];
  onPick: (system: string) => void;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  async function run(c: Collector) {
    setBusy(c.name);
    try { await api.runCollector(c.name); onChanged(); } finally { setBusy(null); }
  }
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
      {systemsOf(collectors, items).map((s) => {
        const n = (st: Status) => s.items.filter((i) => i.status === st && !i.ack).length;
        const acked = s.items.filter((i) => i.ack && i.status !== "ok").length;
        const worst: Status = n("crit") ? "crit" : n("warn") ? "warn" : s.items.length ? "ok" : "unknown";
        return (
          <Card key={s.name} className="p-4">
            <div className="mb-2 flex items-center gap-2">
              <Dot status={worst} />
              <div className="text-base font-semibold">{s.name}</div>
              <span className="text-xs text-muted">{s.items.length} monitored</span>
            </div>
            <div className="space-y-1">
              {s.sources.map((c) => {
                const h = HEALTH[c.health];
                return (
                  <div key={c.name} className="flex items-start gap-2 text-xs text-muted">
                    <Dot status={h.status} />
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-ink/80">{c.label}</span>
                      {c.health === "off"
                        ? <> · {h.label}{c.setup_note ? `: ${c.setup_note}` : ""}</>
                        : <> · {c.kind === "push" ? "relay" : "polled"} every {Math.round(c.expected_sec / 60)} min · {h.label}
                            {c.last_ok ? `, last OK ${ago(c.last_ok)} (${fmtEt(c.last_ok)} ET)` : ""}{c.note ? ` · ${c.note}` : ""}</>}
                      {(c.health === "failing" || (c.last_error && c.health !== "ok" && c.health !== "off")) && (
                        <div className="mt-1 rounded-md bg-red-50 px-2 py-1 text-red-700">{c.last_error}</div>
                      )}
                    </div>
                    {c.kind === "pull" && c.health !== "off" && (
                      <Button variant="ghost" className="px-1.5 py-0.5" disabled={busy === c.name} onClick={() => void run(c)} title={`Run ${c.label} now`}>
                        <Play className={cn("h-3.5 w-3.5", busy === c.name && "animate-pulse")} />
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
            <button className="mt-3 flex w-full gap-4 text-left text-sm" onClick={() => s.items.length && onPick(s.name)} disabled={!s.items.length}>
              <Count label="Critical" n={n("crit")} cls="text-red-600" />
              <Count label="Warning" n={n("warn")} cls="text-amber-600" />
              <Count label="No data" n={n("unknown")} cls="text-gray-500" />
              <Count label="Ack'd" n={acked} cls="text-sky-700" />
              <Count label="OK" n={n("ok")} cls="text-green-600" />
            </button>
          </Card>
        );
      })}
    </div>
  );
}

function Count({ label, n, cls }: { label: string; n: number; cls: string }) {
  return (
    <div>
      <div className={cn("text-lg font-semibold tabular-nums", n ? cls : "text-ink/25")}>{n}</div>
      <div className="text-[11px] uppercase tracking-wide text-muted">{label}</div>
    </div>
  );
}
