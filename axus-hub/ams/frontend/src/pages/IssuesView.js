import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useState } from "react";
import { ExternalLink, History, CheckCheck, Undo2, TicketPlus, TicketCheck, EyeOff, Eye, ChevronRight } from "lucide-react";
import { asdGroupTicketUrl, asdOpenTicketUrl, asdTicketUrl, ticketHover, uniqueTickets } from "@/lib/asd";
import { groupItems } from "@/lib/group";
import { SEVERITY } from "@/lib/api";
import { api, CATEGORY_LABEL } from "@/lib/api";
import { confirmDialog } from "@/lib/confirm";
import { Card } from "@/components/ui";
import { BAR, StatusPill } from "@/components/status";
import { ago, cn, fmtEt, since } from "@/lib/utils";
export function IssuesView({ items, muted, mutes, showOk, ...rest }) {
    // Which groups are unfolded; kept here so the 60 s refresh doesn't fold them again.
    const [expanded, setExpanded] = useState(new Set());
    const toggle = (key) => setExpanded((prev) => { const n = new Set(prev); if (n.has(key))
        n.delete(key);
    else
        n.add(key); return n; });
    const act = { ...rest, expanded, toggle };
    const open = items.filter((i) => i.status !== "ok" && !i.ack);
    const acked = items.filter((i) => i.status !== "ok" && i.ack);
    const ok = showOk ? items.filter((i) => i.status === "ok") : [];
    return (_jsxs("div", { className: "space-y-5", children: [!open.length && !acked.length && !ok.length && (_jsxs(Card, { className: "px-6 py-14 text-center", children: [_jsx("div", { className: "text-lg font-semibold text-green-700", children: "Nothing needs attention" }), _jsx("div", { className: "mt-1 text-sm text-muted", children: "All monitored items matching the filters are OK." })] })), open.length > 0 && _jsx(Section, { title: `Needs attention (${open.length})`, items: open, ...act }), acked.length > 0 && _jsx(Section, { id: "sec-acked", title: `Acknowledged (${acked.length})`, items: acked, ...act, muted: true }), ok.length > 0 && _jsx(Section, { title: `OK (${ok.length})`, items: ok, ...act, muted: true }), _jsx(NotMonitored, { mutes: mutes, items: muted, ...act })] }));
}
function NotMonitored({ mutes, items, ...act }) {
    async function resume(m) {
        if (!(await confirmDialog({ title: "Resume monitoring?", message: `Items matching "${m.pattern}" will count again.`, confirmLabel: "Resume" })))
            return;
        await api.unmute(m.id);
        act.onChanged();
    }
    return (_jsxs("section", { id: "sec-muted", className: "scroll-mt-4", children: [_jsxs("h2", { className: "mb-2 text-sm font-semibold text-muted", children: ["Not monitored (", items.length, " item", items.length === 1 ? "" : "s", " right now, ", mutes.length, " rule", mutes.length === 1 ? "" : "s", ")"] }), mutes.length === 0 && (_jsxs(Card, { className: "px-4 py-3 text-sm text-muted", children: ["No \"Do not monitor\" rules yet. Use the ", _jsx(EyeOff, { className: "inline h-4 w-4 align-text-bottom" }), " icon on an issue or a group to stop counting it, always or outside set hours. Rules and the items they cover are listed here."] })), _jsx(Card, { className: cn("mb-2 divide-y divide-line overflow-hidden", mutes.length === 0 && "hidden"), children: mutes.map((m) => (_jsxs("div", { className: "flex items-center gap-4 border-l-4 border-l-violet-400 px-4 py-2.5 text-sm", children: [_jsx(EyeOff, { className: "h-4 w-4 shrink-0 text-violet-600" }), _jsxs("div", { className: "min-w-0 flex-1", children: [_jsxs("div", { children: [_jsxs("span", { className: "font-medium", children: ["Name contains \"", m.pattern, "\""] }), " ", _jsxs("span", { className: "text-muted", children: ["\u00B7 ", m.matches, " item", m.matches === 1 ? "" : "s", " \u00B7 ", m.rule] })] }), _jsxs("div", { className: "text-xs text-muted", children: [m.note, " \u00B7 ", m.by_name, " ", ago(m.at), " \u00B7 ", m.active ? "ignored right now" : "being monitored right now"] })] }), _jsxs("button", { onClick: () => void resume(m), title: "Resume monitoring (delete this rule)", className: "flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted hover:bg-canvas hover:text-ink", children: [_jsx(Eye, { className: "h-4 w-4" }), " Resume"] })] }, m.id))) }), items.length > 0 && (_jsx(Card, { className: "divide-y divide-line overflow-hidden opacity-75", children: _jsx(Blocks, { items: items, ...act }) }))] }));
}
function Section({ id, title, items, muted, ...act }) {
    return (_jsxs("section", { id: id, className: "scroll-mt-4", children: [_jsx("h2", { className: cn("mb-2 text-sm font-semibold", muted ? "text-muted" : "text-ink"), children: title }), _jsx(Card, { className: "divide-y divide-line overflow-hidden", children: _jsx(Blocks, { items: items, ...act }) })] }));
}
// A group of one is shown as its plain row; two or more fold under a group row.
function Blocks({ items, ...act }) {
    return (_jsx(_Fragment, { children: groupItems(items).map((b) => b.items.length === 1
            ? _jsx(Row, { item: b.items[0], ...act }, b.items[0].id)
            : _jsx(GroupRow, { block: b, ...act }, b.key)) }));
}
function GroupRow({ block: b, ...act }) {
    const open = act.expanded.has(b.key);
    const worst = b.items.reduce((a, c) => (SEVERITY[c.status] > SEVERITY[a.status] ? c : a)).status;
    const oldest = b.items.reduce((a, c) => (c.status_since < a.status_since ? c : a));
    const systems = [...new Set(b.items.map((i) => i.system))].join(", ");
    const unacked = b.items.filter((i) => i.status !== "ok" && !i.ack);
    const anyActiveMute = b.items.some((i) => i.mute?.active);
    const groupTickets = uniqueTickets(b.items);
    return (_jsxs("div", { children: [_jsxs("div", { className: cn("grid cursor-pointer grid-cols-[110px_120px_1fr_auto] items-start gap-4 border-l-4 px-4 py-3 hover:bg-canvas/60", BAR[worst]), onClick: () => act.toggle(b.key), children: [_jsx("div", { className: "pt-0.5", children: _jsx(StatusPill, { status: worst }) }), _jsxs("div", { className: "min-w-0 text-sm", children: [_jsx("div", { className: "font-medium", children: b.items[0].client }), _jsx("div", { className: "truncate text-xs text-muted", title: systems, children: systems })] }), _jsxs("div", { className: "min-w-0", children: [_jsxs("div", { className: "flex items-center gap-1.5 text-sm font-semibold", children: [_jsx(ChevronRight, { className: cn("h-4 w-4 shrink-0 text-muted transition-transform", open && "rotate-90") }), b.info.label, _jsxs("span", { className: "rounded-full bg-canvas px-2 py-0.5 text-xs font-medium text-muted ring-1 ring-line", children: [b.items.length, " items"] })] }), !open && (_jsx("div", { className: "mt-0.5 truncate pl-[22px] text-[13px] text-muted", title: b.items.map((i) => `${i.name}: ${i.summary}`).join("\n"), children: b.items.map((i) => `${i.name.split(" › ").pop()}: ${i.summary}`).join(" · ") }))] }), _jsxs("div", { className: "flex items-center gap-1 whitespace-nowrap", onClick: (e) => e.stopPropagation(), children: [worst !== "ok" && (_jsxs("span", { className: "mr-2 text-xs text-muted", title: `Oldest since ${fmtEt(oldest.status_since)} ET`, children: ["for ", since(oldest.status_since)] })), unacked.length > 0 && (_jsx(IconBtn, { title: `Acknowledge all ${unacked.length}`, onClick: () => act.onAck(unacked), children: _jsx(CheckCheck, { className: "h-4 w-4" }) })), !b.items.some((i) => i.mute) && b.info.pattern && (_jsx(IconBtn, { title: `Do not monitor ${b.info.label} (or only during set hours)`, onClick: () => act.onMute(b.items[0], b.info.pattern), children: _jsx(EyeOff, { className: "h-4 w-4" }) })), groupTickets.length > 0 && _jsx(TicketBadge, { tickets: groupTickets }), worst !== "ok" && !anyActiveMute && groupTickets.length === 0 && (_jsx("a", { href: asdGroupTicketUrl(b.info.label, b.items.filter((i) => i.status !== "ok")), target: "_blank", rel: "noreferrer", title: "Open one Service Desk ticket for the whole group (prefilled, you review before it is created)", className: "rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink", children: _jsx(TicketPlus, { className: "h-4 w-4" }) }))] })] }), open && (_jsx("div", { className: "divide-y divide-line border-t border-line bg-canvas/40 pl-6", children: b.items.map((i) => _jsx(Row, { item: i, ...act }, i.id)) }))] }));
}
function Row({ item: i, onAck, onHistory, onMute, onChanged, }) {
    async function unack() {
        if (!(await confirmDialog({ title: "Remove acknowledgement?", message: `${i.name} will count as an open issue again.`, confirmLabel: "Remove" })))
            return;
        await api.unack(i.id);
        onChanged();
    }
    return (_jsxs("div", { className: cn("grid grid-cols-[110px_120px_1fr_auto] items-start gap-4 border-l-4 px-4 py-3", BAR[i.status]), children: [_jsx("div", { className: "pt-0.5", children: _jsx(StatusPill, { status: i.status }) }), _jsxs("div", { className: "min-w-0 text-sm", children: [_jsx("div", { className: "font-medium", children: i.client }), _jsxs("div", { className: "text-xs text-muted", children: [i.system, " \u00B7 ", CATEGORY_LABEL[i.category] ?? i.category] })] }), _jsxs("div", { className: "min-w-0", children: [_jsx("div", { className: "truncate text-sm font-medium", title: i.name, children: i.name }), _jsx("div", { className: "text-[13px] text-muted", children: i.summary }), i.mute && (_jsxs("div", { className: "mt-1 text-xs text-violet-700", children: [i.mute.active ? "Not monitored right now" : "Monitored now", ": ", i.mute.rule, " (\"", i.mute.pattern, "\", ", i.mute.note, ")"] })), i.ack && (_jsxs("div", { className: "mt-1 text-xs text-sky-800", children: ["Acknowledged by ", i.ack.by_name, " ", ago(i.ack.at), ": ", i.ack.note] }))] }), _jsxs("div", { className: "flex items-center gap-1 whitespace-nowrap", children: [i.status !== "ok" && (_jsxs("span", { className: "mr-2 text-xs text-muted", title: `Since ${fmtEt(i.status_since)} ET`, children: ["for ", since(i.status_since)] })), i.status !== "ok" && !i.ack && (_jsx(IconBtn, { title: "Acknowledge", onClick: () => onAck([i]), children: _jsx(CheckCheck, { className: "h-4 w-4" }) })), i.ack && _jsx(IconBtn, { title: "Remove acknowledgement", onClick: () => void unack(), children: _jsx(Undo2, { className: "h-4 w-4" }) }), !i.mute && (_jsx(IconBtn, { title: "Do not monitor (or monitor only during set hours)", onClick: () => onMute(i), children: _jsx(EyeOff, { className: "h-4 w-4" }) })), i.tickets.length > 0 && _jsx(TicketBadge, { tickets: uniqueTickets([i]) }), i.status !== "ok" && !i.mute?.active && i.tickets.length === 0 && (_jsx("a", { href: asdTicketUrl(i), target: "_blank", rel: "noreferrer", title: "Open a Service Desk ticket (prefilled, you review before it is created)", className: "rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink", children: _jsx(TicketPlus, { className: "h-4 w-4" }) })), _jsx(IconBtn, { title: "History (30 days)", onClick: () => onHistory(i), children: _jsx(History, { className: "h-4 w-4" }) }), i.link && (_jsx("a", { href: i.link, target: "_blank", rel: "noreferrer", title: "Open in source system", className: "rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink", children: _jsx(ExternalLink, { className: "h-4 w-4" }) }))] })] }));
}
// "A ticket already exists": number(s) on hover, click opens the newest in Service Desk.
function TicketBadge({ tickets }) {
    return (_jsxs("a", { href: asdOpenTicketUrl(tickets[0].asd_id), target: "_blank", rel: "noreferrer", title: ticketHover(tickets), className: "mr-1 inline-flex items-center gap-1 rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700 ring-1 ring-green-200 hover:ring-green-400", children: [_jsx(TicketCheck, { className: "h-3.5 w-3.5" }), "Ticket", tickets.length > 1 ? `s (${tickets.length})` : ""] }));
}
function IconBtn({ title, onClick, children }) {
    return (_jsx("button", { title: title, onClick: onClick, className: "rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink", children: children }));
}
