import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useState } from "react";
import { Play } from "lucide-react";
import { api } from "@/lib/api";
import { Button, Card } from "@/components/ui";
import { Dot } from "@/components/status";
import { ago, cn, fmtEt } from "@/lib/utils";
const HEALTH = {
    ok: { label: "Reporting", status: "ok" },
    failing: { label: "Last run failed", status: "crit" },
    stale: { label: "Stale", status: "warn" },
    never: { label: "No data yet", status: "unknown" },
    off: { label: "Not set up yet", status: "unknown" },
};
// Systems a source feeds before it has produced any items (so a source that is
// not set up yet still shows under the right system).
const DEFAULT_SYSTEMS = {
    "3cx": ["3CX"],
    mail: ["3CX", "Azure Backup", "FortiGate"],
    prtg: ["PRTG"], meraki: ["Meraki"], "veeam-vspc": ["Veeam VSPC"], "veeam-vcc": ["Veeam VCC"],
    aws: ["AWS Lightsail"], azure: ["Azure"], web: ["Web"],
};
// One card per monitored SYSTEM (3CX, Meraki, PRTG...), listing the sources that
// feed it: 3CX comes from the alert emails and, per PBX, the 3CX API.
export function systemsOf(collectors, items) {
    const map = new Map();
    const get = (name) => map.get(name) ?? map.set(name, { name, items: [], sources: [] }).get(name);
    for (const i of items)
        get(i.system).items.push(i);
    for (const c of collectors) {
        const fed = new Set(items.filter((i) => i.collector === c.name).map((i) => i.system));
        const names = fed.size ? [...fed] : DEFAULT_SYSTEMS[c.name] ?? [c.label];
        for (const n of names)
            get(n).sources.push(c);
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}
export function SystemsView({ collectors, items, onPick, onChanged, }) {
    const [busy, setBusy] = useState(null);
    async function run(c) {
        setBusy(c.name);
        try {
            await api.runCollector(c.name);
            onChanged();
        }
        finally {
            setBusy(null);
        }
    }
    return (_jsx("div", { className: "grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3", children: systemsOf(collectors, items).map((s) => {
            const n = (st) => s.items.filter((i) => i.status === st && !i.ack).length;
            const acked = s.items.filter((i) => i.ack && i.status !== "ok").length;
            const worst = n("crit") ? "crit" : n("warn") ? "warn" : s.items.length ? "ok" : "unknown";
            return (_jsxs(Card, { className: "p-4", children: [_jsxs("div", { className: "mb-2 flex items-center gap-2", children: [_jsx(Dot, { status: worst }), _jsx("div", { className: "text-base font-semibold", children: s.name }), _jsxs("span", { className: "text-xs text-muted", children: [s.items.length, " monitored"] })] }), _jsx("div", { className: "space-y-1", children: s.sources.map((c) => {
                            const h = HEALTH[c.health];
                            return (_jsxs("div", { className: "flex items-start gap-2 text-xs text-muted", children: [_jsx(Dot, { status: h.status }), _jsxs("div", { className: "min-w-0 flex-1", children: [_jsx("span", { className: "font-medium text-ink/80", children: c.label }), c.health === "off"
                                                ? _jsxs(_Fragment, { children: [" \u00B7 ", h.label, c.setup_note ? `: ${c.setup_note}` : ""] })
                                                : _jsxs(_Fragment, { children: [" \u00B7 ", c.kind === "push" ? "relay" : "polled", " every ", Math.round(c.expected_sec / 60), " min \u00B7 ", h.label, c.last_ok ? `, last OK ${ago(c.last_ok)} (${fmtEt(c.last_ok)} ET)` : "", c.note ? ` · ${c.note}` : ""] }), (c.health === "failing" || (c.last_error && c.health !== "ok" && c.health !== "off")) && (_jsx("div", { className: "mt-1 rounded-md bg-red-50 px-2 py-1 text-red-700", children: c.last_error }))] }), c.kind === "pull" && c.health !== "off" && (_jsx(Button, { variant: "ghost", className: "px-1.5 py-0.5", disabled: busy === c.name, onClick: () => void run(c), title: `Run ${c.label} now`, children: _jsx(Play, { className: cn("h-3.5 w-3.5", busy === c.name && "animate-pulse") }) }))] }, c.name));
                        }) }), _jsxs("button", { className: "mt-3 flex w-full gap-4 text-left text-sm", onClick: () => s.items.length && onPick(s.name), disabled: !s.items.length, children: [_jsx(Count, { label: "Critical", n: n("crit"), cls: "text-red-600" }), _jsx(Count, { label: "Warning", n: n("warn"), cls: "text-amber-600" }), _jsx(Count, { label: "No data", n: n("unknown"), cls: "text-gray-500" }), _jsx(Count, { label: "Ack'd", n: acked, cls: "text-sky-700" }), _jsx(Count, { label: "OK", n: n("ok"), cls: "text-green-600" })] })] }, s.name));
        }) }));
}
function Count({ label, n, cls }) {
    return (_jsxs("div", { children: [_jsx("div", { className: cn("text-lg font-semibold tabular-nums", n ? cls : "text-ink/25"), children: n }), _jsx("div", { className: "text-[11px] uppercase tracking-wide text-muted", children: label })] }));
}
