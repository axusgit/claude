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
};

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
      {collectors.map((c) => {
        const mine = items.filter((i) => i.collector === c.name);
        const n = (s: Status) => mine.filter((i) => i.status === s && !i.ack).length;
        const acked = mine.filter((i) => i.ack && i.status !== "ok").length;
        const h = HEALTH[c.health];
        const system = mine[0]?.system;
        return (
          <Card key={c.name} className="p-4">
            <div className="mb-1 flex items-center gap-2">
              <Dot status={h.status} />
              <div className="text-base font-semibold">{c.label}</div>
              <span className="text-xs text-muted">{c.kind === "push" ? "relay" : "polled"} every {Math.round(c.expected_sec / 60)} min</span>
              {c.kind === "pull" && (
                <Button variant="ghost" className="ml-auto px-2 py-1" disabled={busy === c.name} onClick={() => void run(c)} title="Run now">
                  <Play className={cn("h-3.5 w-3.5", busy === c.name && "animate-pulse")} />
                </Button>
              )}
            </div>
            <div className="text-xs text-muted">
              {h.label}{c.last_ok ? `, last OK ${ago(c.last_ok)} (${fmtEt(c.last_ok)} ET)` : ""}{c.note ? ` · ${c.note}` : ""}
            </div>
            {c.health === "failing" || (c.last_error && c.health !== "ok") ? (
              <div className="mt-2 rounded-md bg-red-50 px-2 py-1.5 text-xs text-red-700">{c.last_error}</div>
            ) : null}
            <button className="mt-3 flex w-full gap-4 text-left text-sm" onClick={() => system && onPick(system)} disabled={!system}>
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
