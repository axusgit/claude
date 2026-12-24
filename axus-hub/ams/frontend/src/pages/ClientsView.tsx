import { useMemo } from "react";
import { CATEGORY_LABEL, SEVERITY, type Item, type Status } from "@/lib/api";
import { Card } from "@/components/ui";
import { BAR, Dot } from "@/components/status";
import { cn } from "@/lib/utils";

// Effective status for rollups: an acknowledged issue doesn't make a client red.
function eff(i: Item): Status {
  return i.ack ? "ok" : i.status;
}

export function ClientsView({ items, onPick }: { items: Item[]; onPick: (client: string, system?: string) => void }) {
  const groups = useMemo(() => {
    const m = new Map<string, Item[]>();
    for (const i of items) {
      if (!m.has(i.client)) m.set(i.client, []);
      m.get(i.client)!.push(i);
    }
    return [...m.entries()]
      .map(([client, list]) => {
        const worst = list.reduce<Status>((w, i) => (SEVERITY[eff(i)] > SEVERITY[w] ? eff(i) : w), "ok");
        const open = list.filter((i) => eff(i) !== "ok").length;
        const cats = new Map<string, Status>();
        for (const i of list) {
          const prev = cats.get(i.category) ?? "ok";
          cats.set(i.category, SEVERITY[eff(i)] > SEVERITY[prev] ? eff(i) : prev);
        }
        return { client, list, worst, open, cats };
      })
      .sort((a, b) => SEVERITY[b.worst] - SEVERITY[a.worst] || (a.client === "Axus" ? -1 : b.client === "Axus" ? 1 : a.client.localeCompare(b.client)));
  }, [items]);

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {groups.map((g) => (
        <Card key={g.client} className={cn("cursor-pointer border-l-4 p-4 hover:border-brand/40", BAR[g.worst])} onClick={() => onPick(g.client)}>
          <div className="mb-2 flex items-center justify-between">
            <div className="text-base font-semibold">{g.client}</div>
            <div className={cn("text-sm", g.open ? "font-semibold text-red-700" : "text-green-700")}>
              {g.open ? `${g.open} open` : "All OK"}
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {[...g.cats.entries()].sort().map(([cat, st]) => (
              <span key={cat} className="inline-flex items-center gap-1.5 rounded-md border border-line px-2 py-0.5 text-xs">
                <Dot status={st} className="h-2 w-2" /> {CATEGORY_LABEL[cat] ?? cat}
              </span>
            ))}
          </div>
          <div className="mt-2 text-xs text-muted">{g.list.length} checks</div>
        </Card>
      ))}
    </div>
  );
}
