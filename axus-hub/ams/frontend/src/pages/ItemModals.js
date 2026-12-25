import { jsxs as _jsxs, jsx as _jsx, Fragment as _Fragment } from "react/jsx-runtime";
import { useEffect, useState } from "react";
import { api, STATUS_LABEL } from "@/lib/api";
import { Button, Input, Modal, Textarea } from "@/components/ui";
import { Dot } from "@/components/status";
import { cn, fmtEt } from "@/lib/utils";
export function AckModal({ items, onClose, onDone }) {
    const [note, setNote] = useState("");
    const [err, setErr] = useState(null);
    const [busy, setBusy] = useState(false);
    async function save() {
        setBusy(true);
        try {
            for (const it of items)
                await api.ack(it.id, note);
            onDone();
        }
        catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
            setBusy(false);
        }
    }
    return (_jsxs(Modal, { title: items.length > 1 ? `Acknowledge ${items.length} issues` : "Acknowledge issue", onClose: onClose, width: "max-w-lg", children: [_jsx("div", { className: "mb-3 max-h-40 overflow-auto text-sm", children: items.map((it) => (_jsxs("div", { className: "mb-1", children: [_jsxs("div", { className: "font-medium", children: [it.client, " \u00B7 ", it.name] }), _jsx("div", { className: "text-muted", children: it.summary })] }, it.id))) }), _jsx("p", { className: "mb-2 text-xs text-muted", children: "It stays listed under Acknowledged and drops out of the alarm count. It comes back automatically if it gets worse, and the acknowledgement clears when it recovers." }), _jsx(Textarea, { rows: 3, autoFocus: true, placeholder: "Note, e.g. 'Known ISP outage, ticket T-1234'", value: note, onChange: (e) => setNote(e.target.value) }), err && _jsx("div", { className: "mt-2 text-sm text-red-600", children: err }), _jsxs("div", { className: "mt-4 flex justify-end gap-2", children: [_jsx(Button, { variant: "ghost", onClick: onClose, children: "Cancel" }), _jsx(Button, { onClick: () => void save(), disabled: busy || !note.trim(), children: "Acknowledge" })] })] }));
}
export function HistoryModal({ item, onClose }) {
    const [events, setEvents] = useState(null);
    useEffect(() => {
        api.events(item.id).then((r) => setEvents(r.events)).catch(() => setEvents([]));
    }, [item.id]);
    return (_jsxs(Modal, { title: "Status history, last 30 days", onClose: onClose, width: "max-w-2xl", children: [_jsxs("div", { className: "mb-3 text-sm", children: [_jsxs("div", { className: "font-medium", children: [item.client, " \u00B7 ", item.name] }), _jsxs("div", { className: "text-xs text-muted", children: ["First seen ", fmtEt(item.first_seen), " ET"] })] }), _jsx("div", { className: "max-h-[55vh] overflow-auto rounded-lg border border-line", children: events === null ? (_jsx("div", { className: "p-4 text-sm text-muted", children: "Loading" })) : events.length === 0 ? (_jsx("div", { className: "p-4 text-sm text-muted", children: "No status changes recorded." })) : (_jsx("table", { className: "w-full text-sm", children: _jsx("tbody", { children: events.map((e, idx) => (_jsxs("tr", { className: "border-t border-line first:border-t-0", children: [_jsx("td", { className: "whitespace-nowrap px-3 py-2 text-muted", children: fmtEt(e.at) }), _jsx("td", { className: "whitespace-nowrap px-3 py-2", children: _jsxs("span", { className: "inline-flex items-center gap-1.5", children: [e.new_status in STATUS_LABEL && _jsx(Dot, { status: e.new_status }), STATUS_LABEL[e.new_status] ?? e.new_status] }) }), _jsx("td", { className: "px-3 py-2 text-[13px] text-muted", children: e.summary })] }, idx))) }) })) }), _jsx("div", { className: "mt-4 flex justify-end", children: _jsx(Button, { variant: "outline", onClick: onClose, children: "Close" }) })] }));
}
// "Do not monitor": a rule matching every item whose name contains the text, so one rule
// can cover a whole device (e.g. "OBFH-MMC3" = the bus firewall, its WAN links, its sensors).
export function MuteModal({ item, initial, items, onClose, onDone }) {
    // Default: the device-looking part of the name ("PCHG-CHA-FW01-WAN2 › Ping" → PCHG-CHA-FW01-WAN2).
    const [pattern, setPattern] = useState(() => {
        if (initial)
            return initial;
        const parts = item.name.split(" › ").map((t) => t.split(" ")[0]);
        return [...parts].reverse().find((t) => t.split("-").length >= 3) ?? parts[0];
    });
    const [note, setNote] = useState("");
    const [mode, setMode] = useState("hours");
    const [start, setStart] = useState("07:00");
    const [end, setEnd] = useState("19:00");
    const [weekdays, setWeekdays] = useState(false);
    const [err, setErr] = useState(null);
    const [busy, setBusy] = useState(false);
    const p = pattern.trim().toLowerCase();
    const matches = p.length >= 3 ? items.filter((i) => i.name.toLowerCase().includes(p)) : [];
    async function save() {
        setBusy(true);
        try {
            await api.mute({ pattern: pattern.trim(), note, mode, start_hm: start, end_hm: end, weekdays_only: weekdays });
            onDone();
        }
        catch (e) {
            setErr(e instanceof Error ? e.message : String(e));
            setBusy(false);
        }
    }
    return (_jsxs(Modal, { title: "Do not monitor", onClose: onClose, width: "max-w-xl", children: [_jsx("p", { className: "mb-3 text-xs text-muted", children: "Matching items are left out of the counts, the overall status and the morning email, and are listed under \"Not monitored\". Their status keeps being recorded." }), _jsx("label", { className: "mb-1 block text-sm font-medium", children: "Items whose name contains" }), _jsx(Input, { value: pattern, onChange: (e) => setPattern(e.target.value) }), _jsx("div", { className: "mt-1.5 max-h-32 overflow-auto rounded-md border border-line bg-canvas px-2.5 py-1.5 text-xs", children: matches.length === 0 ? _jsx("span", { className: "text-muted", children: "No items match" }) : (_jsxs(_Fragment, { children: [_jsxs("div", { className: "mb-0.5 font-medium", children: [matches.length, " item", matches.length === 1 ? "" : "s", ":"] }), matches.slice(0, 30).map((i) => _jsxs("div", { className: "truncate text-muted", children: [i.client, " \u00B7 ", i.system, " \u00B7 ", i.name] }, i.id)), matches.length > 30 && _jsxs("div", { className: "text-muted", children: ["and ", matches.length - 30, " more"] })] })) }), _jsxs("div", { className: "mt-4 space-y-2 text-sm", children: [_jsxs("label", { className: "flex items-center gap-2", children: [_jsx("input", { type: "radio", checked: mode === "hours", onChange: () => setMode("hours") }), "Monitor only between", _jsx(Input, { type: "time", className: "w-36", value: start, onChange: (e) => setStart(e.target.value), disabled: mode !== "hours" }), "and", _jsx(Input, { type: "time", className: "w-36", value: end, onChange: (e) => setEnd(e.target.value), disabled: mode !== "hours" }), "ET"] }), _jsxs("label", { className: cn("ml-6 flex items-center gap-2", mode !== "hours" && "opacity-50"), children: [_jsx("input", { type: "checkbox", checked: weekdays, disabled: mode !== "hours", onChange: (e) => setWeekdays(e.target.checked) }), "Weekdays only (not monitored Saturday and Sunday)"] }), _jsxs("label", { className: "flex items-center gap-2", children: [_jsx("input", { type: "radio", checked: mode === "always", onChange: () => setMode("always") }), "Never monitor"] })] }), _jsx("label", { className: "mb-1 mt-4 block text-sm font-medium", children: "Note" }), _jsx(Textarea, { rows: 2, placeholder: "e.g. 'Mobile clinic bus, powered off at night'", value: note, onChange: (e) => setNote(e.target.value) }), err && _jsx("div", { className: "mt-2 text-sm text-red-600", children: err }), _jsxs("div", { className: "mt-4 flex justify-end gap-2", children: [_jsx(Button, { variant: "ghost", onClick: onClose, children: "Cancel" }), _jsx(Button, { onClick: () => void save(), disabled: busy || !note.trim() || matches.length === 0, children: "Save rule" })] })] }));
}
