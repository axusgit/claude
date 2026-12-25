import { useCallback, useEffect, useMemo, useState } from "react";
import { Moon, RefreshCw, Search, Sun } from "lucide-react";
import logo from "@/assets/axus-logo.png";
import logoDark from "@/assets/axus-logo-dark.png";
import { api, SEVERITY, type Item, type Me, type State, type Status } from "@/lib/api";
import { ConfirmHost } from "@/lib/confirm";
import { ago, cn } from "@/lib/utils";
import { Button, Input, Select } from "@/components/ui";
import { IssuesView } from "@/pages/IssuesView";
import { ClientsView } from "@/pages/ClientsView";
import { SystemsView } from "@/pages/SystemsView";
import { AckModal, HistoryModal, MuteModal } from "@/pages/ItemModals";

type View = "issues" | "clients" | "systems";
const REFRESH_MS = 60_000;

function useTheme() {
  const [theme, setTheme] = useState<string>(() => document.documentElement.getAttribute("data-theme") || "light");
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem("ams-theme", theme); } catch { /* theme still applies this session */ }
  }, [theme]);
  return { theme, toggle: () => setTheme((t) => (t === "dark" ? "light" : "dark")) };
}

export function App() {
  const { theme, toggle } = useTheme();
  const [me, setMe] = useState<Me | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState<View>(() => {
    const q = new URLSearchParams(location.search).get("view") as View | null;
    return q && ["issues", "clients", "systems"].includes(q) ? q : (localStorage.getItem("ams:view") as View) || "issues";
  });
  const [client, setClient] = useState("");
  const [system, setSystem] = useState("");
  const [query, setQuery] = useState("");
  const [showOk, setShowOk] = useState(false);
  const [ackItems, setAckItems] = useState<Item[] | null>(null);
  const [historyItem, setHistoryItem] = useState<Item | null>(null);
  const [muteTarget, setMuteTarget] = useState<{ item: Item; pattern?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setState(await api.state());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    api.me().then(setMe).catch((e) => setError(e.message));
    void load();
    const t = setInterval(() => void load(), REFRESH_MS);
    // Coming back from the Service Desk tab: refresh so a new ticket badge shows at once.
    const onFocus = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onFocus);
    return () => { clearInterval(t); document.removeEventListener("visibilitychange", onFocus); };
  }, [load]);

  useEffect(() => localStorage.setItem("ams:view", view), [view]);

  const allItems = state?.items ?? [];
  // Items under a "do not monitor" rule that is in effect right now are kept apart:
  // they don't count anywhere and are listed under "Not monitored".
  const items = useMemo(() => allItems.filter((i) => !i.mute?.active), [allItems]);
  const mutedItems = useMemo(() => allItems.filter((i) => i.mute?.active), [allItems]);
  const counts = useMemo(() => {
    const c = { crit: 0, warn: 0, unknown: 0, ok: 0, acked: 0, muted: mutedItems.length };
    for (const i of items) {
      if (i.status !== "ok" && i.ack) c.acked++;
      else c[i.status]++;
    }
    return c;
  }, [items, mutedItems]);

  const clients = useMemo(() => [...new Set(items.map((i) => i.client))].sort(), [items]);
  const systems = useMemo(() => [...new Set(items.map((i) => i.system))].sort(), [items]);

  const match = useCallback((list: Item[]) => {
    const q = query.trim().toLowerCase();
    return list
      .filter((i) => (!client || i.client === client) && (!system || i.system === system))
      .filter((i) => !q || `${i.name} ${i.summary} ${i.client} ${i.system}`.toLowerCase().includes(q))
      .sort((a, b) =>
        Number(!!a.ack) - Number(!!b.ack) ||
        SEVERITY[b.status] - SEVERITY[a.status] ||
        new Date(a.status_since).getTime() - new Date(b.status_since).getTime() ||
        a.client.localeCompare(b.client),
      );
  }, [client, system, query]);
  const filtered = useMemo(() => match(items), [match, items]);
  const filteredMuted = useMemo(() => match(mutedItems), [match, mutedItems]);

  const badSources = (state?.collectors ?? []).filter((c) => c.health !== "ok" && c.health !== "off");

  function drill(next: { client?: string; system?: string }) {
    setClient(next.client ?? "");
    setSystem(next.system ?? "");
    setShowOk(true);
    setView("issues");
  }

  return (
    <div className="min-h-full">
      <ConfirmHost />
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex max-w-[1400px] items-center gap-4 px-5 py-3">
          <img src={theme === "dark" ? logoDark : logo} alt="Axus" className="h-7 w-auto" />
          <div className="leading-tight">
            <div className="text-[15px] font-semibold">Axus Monitoring System</div>
            <div className="text-xs text-muted">
              {state ? `Updated ${ago(state.generated_at)}` : "Loading"} · auto-refresh every minute
            </div>
          </div>
          <nav className="ml-6 flex rounded-lg border border-line p-0.5 text-sm">
            {(["issues", "clients", "systems"] as View[]).map((v) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={cn("rounded-md px-3 py-1.5 capitalize", view === v ? "bg-brand text-white" : "text-ink hover:bg-canvas")}
              >
                {v === "issues" ? "Issues" : v === "clients" ? "By client" : "By system"}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <button type="button" onClick={toggle} title="Toggle dark / light" aria-label="Toggle dark / light"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-line text-muted hover:text-ink">
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
            <Button variant="outline" onClick={() => void load()} disabled={loading}>
              <RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} /> Refresh
            </Button>
            {me && <span className="text-sm text-muted">{me.name}</span>}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1400px] px-5 py-5">
        {error && (
          <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
        )}

        <SummaryBar counts={counts} total={items.length} onPick={(s) => {
          setClient(""); setSystem(""); setShowOk(s === "ok"); setView("issues");
          if (s === "muted" || s === "acked") setTimeout(() => document.getElementById(`sec-${s}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
        }} />

        {state?.asd_error && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
            <b>Service Desk tickets unavailable:</b> can't read open tickets right now, so ticket badges may be missing or out of date.
          </div>
        )}
        {badSources.length > 0 && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900">
            <b>Sources not reporting:</b>{" "}
            {badSources.map((c) => `${c.label} (${c.health === "never" ? "no data yet" : c.health}${c.last_ok ? `, last OK ${ago(c.last_ok)}` : ""})`).join(" · ")}
          </div>
        )}

        {view !== "systems" && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <div className="relative w-72">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted" />
              <Input className="pl-8" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <Select className="w-44" value={client} onChange={(e) => setClient(e.target.value)}>
              <option value="">All clients</option>
              {clients.map((c) => <option key={c}>{c}</option>)}
            </Select>
            <Select className="w-44" value={system} onChange={(e) => setSystem(e.target.value)}>
              <option value="">All systems</option>
              {systems.map((s) => <option key={s}>{s}</option>)}
            </Select>
            {view === "issues" && (
              <label className="ml-2 flex items-center gap-2 text-sm text-muted">
                <input type="checkbox" checked={showOk} onChange={(e) => setShowOk(e.target.checked)} /> Show OK items too
              </label>
            )}
            {(client || system || query) && (
              <Button variant="ghost" onClick={() => { setClient(""); setSystem(""); setQuery(""); }}>Clear filters</Button>
            )}
          </div>
        )}

        {view === "issues" && (
          <IssuesView items={filtered} muted={filteredMuted} mutes={state?.mutes ?? []} showOk={showOk}
            onAck={setAckItems} onHistory={setHistoryItem} onMute={(item, pattern) => setMuteTarget({ item, pattern })} onChanged={load} />
        )}
        {view === "clients" && <ClientsView items={filtered} onPick={(c, s) => drill({ client: c, system: s })} />}
        {view === "systems" && state && (
          <SystemsView collectors={state.collectors} items={items} onPick={(s) => drill({ system: s })} onChanged={load} />
        )}
      </main>

      {ackItems && <AckModal items={ackItems} onClose={() => setAckItems(null)} onDone={() => { setAckItems(null); void load(); }} />}
      {historyItem && <HistoryModal item={historyItem} onClose={() => setHistoryItem(null)} />}
      {muteTarget && <MuteModal item={muteTarget.item} initial={muteTarget.pattern} items={allItems} onClose={() => setMuteTarget(null)} onDone={() => { setMuteTarget(null); void load(); }} />}
    </div>
  );
}

function SummaryBar({
  counts, total, onPick,
}: {
  counts: Record<Status | "acked" | "muted", number>;
  total: number;
  onPick: (s: Status | "acked" | "muted") => void;
}) {
  const tiles: Array<{ k: Status | "acked" | "muted"; label: string; cls: string }> = [
    { k: "crit", label: "Critical", cls: "text-red-600" },
    { k: "warn", label: "Warning", cls: "text-amber-600" },
    { k: "unknown", label: "No data", cls: "text-gray-500" },
    { k: "acked", label: "Acknowledged", cls: "text-sky-700" },
    { k: "ok", label: `OK of ${total}`, cls: "text-green-600" },
    { k: "muted", label: "Not monitored", cls: "text-violet-700" },
  ];
  const allClear = counts.crit + counts.warn + counts.unknown === 0;
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-7">
      <div className={cn("col-span-2 rounded-[var(--radius-card)] border px-4 py-3 md:col-span-1",
        allClear ? "border-green-200 bg-green-50" : counts.crit ? "border-red-200 bg-red-50" : "border-amber-200 bg-amber-50")}>
        <div className="text-xs font-medium uppercase tracking-wide text-muted">Overall</div>
        <div className={cn("text-xl font-semibold", allClear ? "text-green-700" : counts.crit ? "text-red-700" : "text-amber-700")}>
          {allClear ? "All clear" : counts.crit ? "Action needed" : "Check warnings"}
        </div>
      </div>
      {tiles.map((t) => (
        <button key={t.k} onClick={() => onPick(t.k)}
          className="rounded-[var(--radius-card)] border border-line bg-surface px-4 py-3 text-left shadow-sm hover:border-brand/50">
          <div className="text-xs font-medium uppercase tracking-wide text-muted">{t.label}</div>
          <div className={cn("text-2xl font-semibold tabular-nums", counts[t.k] ? t.cls : "text-ink/30")}>{counts[t.k]}</div>
        </button>
      ))}
    </div>
  );
}
