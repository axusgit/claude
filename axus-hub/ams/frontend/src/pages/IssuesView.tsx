import { useState } from "react";
import { ExternalLink, History, CheckCheck, Undo2, TicketPlus, TicketCheck, EyeOff, Eye, ChevronRight } from "lucide-react";
import { asdGroupTicketUrl, asdOpenTicketUrl, asdTicketUrl, ticketHover, uniqueTickets } from "@/lib/asd";
import type { TicketRef } from "@/lib/api";
import { groupItems, type Block } from "@/lib/group";
import { SEVERITY } from "@/lib/api";
import { api, CATEGORY_LABEL, type Item, type Mute } from "@/lib/api";
import { confirmDialog } from "@/lib/confirm";
import { Card } from "@/components/ui";
import { BAR, StatusPill } from "@/components/status";
import { ago, cn, fmtEt, since } from "@/lib/utils";

interface RowActions {
  onAck: (items: Item[]) => void;
  onHistory: (i: Item) => void;
  onMute: (i: Item, pattern?: string) => void;
  onChanged: () => void;
  expanded: Set<string>;
  toggle: (key: string) => void;
}

export function IssuesView({
  items, muted, mutes, showOk, ...rest
}: Omit<RowActions, "expanded" | "toggle"> & {
  items: Item[];
  muted: Item[];
  mutes: Mute[];
  showOk: boolean;
}) {
  // Which groups are unfolded; kept here so the 60 s refresh doesn't fold them again.
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setExpanded((prev) => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const act: RowActions = { ...rest, expanded, toggle };
  const open = items.filter((i) => i.status !== "ok" && !i.ack);
  const acked = items.filter((i) => i.status !== "ok" && i.ack);
  const recovered = items.filter((i) => i.status === "ok" && i.recovered && i.tickets.length > 0);
  const ok = showOk ? items.filter((i) => i.status === "ok" && !recovered.includes(i)) : [];

  return (
    <div className="space-y-5">
      {!open.length && !acked.length && !ok.length && !recovered.length && (
        <Card className="px-6 py-14 text-center">
          <div className="text-lg font-semibold text-green-700">Nothing needs attention</div>
          <div className="mt-1 text-sm text-muted">All monitored items matching the filters are OK.</div>
        </Card>
      )}
      {open.length > 0 && <Section title={`Needs attention (${open.length})`} items={open} {...act} />}
      {recovered.length > 0 && (
        <Section title={`Back to normal, ticket still open (${uniqueTickets(recovered).length})`}
          note="These alerts recovered while their Service Desk ticket is open: update or close the ticket."
          items={recovered} {...act} />
      )}
      {acked.length > 0 && <Section id="sec-acked" title={`Acknowledged (${acked.length})`} items={acked} {...act} muted />}
      {ok.length > 0 && <Section title={`OK (${ok.length})`} items={ok} {...act} muted />}
      <NotMonitored mutes={mutes} items={muted} {...act} />
    </div>
  );
}

function NotMonitored({ mutes, items, ...act }: RowActions & { mutes: Mute[]; items: Item[] }) {
  async function resume(m: Mute) {
    if (!(await confirmDialog({ title: "Resume monitoring?", message: `Items matching "${m.pattern}" will count again.`, confirmLabel: "Resume" }))) return;
    await api.unmute(m.id);
    act.onChanged();
  }
  return (
    <section id="sec-muted" className="scroll-mt-4">
      <h2 className="mb-2 text-sm font-semibold text-muted">Not monitored ({items.length} item{items.length === 1 ? "" : "s"} right now, {mutes.length} rule{mutes.length === 1 ? "" : "s"})</h2>
      {mutes.length === 0 && (
        <Card className="px-4 py-3 text-sm text-muted">
          No "Do not monitor" rules yet. Use the <EyeOff className="inline h-4 w-4 align-text-bottom" /> icon on an issue or a group
          to stop counting it, always or outside set hours. Rules and the items they cover are listed here.
        </Card>
      )}
      <Card className={cn("mb-2 divide-y divide-line overflow-hidden", mutes.length === 0 && "hidden")}>
        {mutes.map((m) => (
          <div key={m.id} className="flex items-center gap-4 border-l-4 border-l-violet-400 px-4 py-2.5 text-sm">
            <EyeOff className="h-4 w-4 shrink-0 text-violet-600" />
            <div className="min-w-0 flex-1">
              <div><span className="font-medium">Name contains "{m.pattern}"</span> <span className="text-muted">· {m.matches} item{m.matches === 1 ? "" : "s"} · {m.rule}</span></div>
              <div className="text-xs text-muted">{m.note} · {m.by_name} {ago(m.at)} · {m.active ? "ignored right now" : "being monitored right now"}</div>
            </div>
            <button onClick={() => void resume(m)} title="Resume monitoring (delete this rule)"
              className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted hover:bg-canvas hover:text-ink">
              <Eye className="h-4 w-4" /> Resume
            </button>
          </div>
        ))}
      </Card>
      {items.length > 0 && (
        <Card className="divide-y divide-line overflow-hidden opacity-75">
          <Blocks items={items} {...act} />
        </Card>
      )}
    </section>
  );
}

function Section({
  id, title, note, items, muted, ...act
}: RowActions & {
  id?: string;
  title: string;
  note?: string;
  items: Item[];
  muted?: boolean;
}) {
  return (
    <section id={id} className="scroll-mt-4">
      <h2 className={cn("text-sm font-semibold", note ? "mb-0.5" : "mb-2", muted ? "text-muted" : "text-ink")}>{title}</h2>
      {note && <p className="mb-2 text-xs text-muted">{note}</p>}
      <Card className="divide-y divide-line overflow-hidden">
        <Blocks items={items} {...act} />
      </Card>
    </section>
  );
}

// A group of one is shown as its plain row; two or more fold under a group row.
function Blocks({ items, ...act }: RowActions & { items: Item[] }) {
  return (
    <>
      {groupItems(items).map((b) =>
        b.items.length === 1
          ? <Row key={b.items[0].id} item={b.items[0]} {...act} />
          : <GroupRow key={b.key} block={b} {...act} />,
      )}
    </>
  );
}

function GroupRow({ block: b, ...act }: RowActions & { block: Block }) {
  const open = act.expanded.has(b.key);
  const worst = b.items.reduce((a, c) => (SEVERITY[c.status] > SEVERITY[a.status] ? c : a)).status;
  const oldest = b.items.reduce((a, c) => (c.status_since < a.status_since ? c : a));
  const systems = [...new Set(b.items.map((i) => i.system))].join(", ");
  const unacked = b.items.filter((i) => i.status !== "ok" && !i.ack);
  const anyActiveMute = b.items.some((i) => i.mute?.active);
  // A ticket belongs to the alerts it matches (asd.ts): the group row shows it only when it
  // covers every open alert; otherwise "N of M ticketed", and the new-ticket button covers the rest.
  const openItems = b.items.filter((i) => i.status !== "ok");
  const untracked = openItems.filter((i) => i.tickets.length === 0);
  const groupTickets = uniqueTickets(b.items);
  const allCovered = openItems.length > 0 && untracked.length === 0
    && openItems.every((i) => i.tickets.length === groupTickets.length);
  return (
    <div>
      <div className={cn("grid cursor-pointer grid-cols-[110px_120px_1fr_auto] items-start gap-4 border-l-4 px-4 py-3 hover:bg-canvas/60", BAR[worst])}
        onClick={() => act.toggle(b.key)}>
        <div className="pt-0.5"><StatusPill status={worst} /></div>
        <div className="min-w-0 text-sm">
          <div className="font-medium">{b.items[0].client}</div>
          <div className="truncate text-xs text-muted" title={systems}>{systems}</div>
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-semibold">
            <ChevronRight className={cn("h-4 w-4 shrink-0 text-muted transition-transform", open && "rotate-90")} />
            {b.info.label}
            <span className="rounded-full bg-canvas px-2 py-0.5 text-xs font-medium text-muted ring-1 ring-line">{b.items.length} items</span>
          </div>
          {!open && (
            <div className="mt-0.5 truncate pl-[22px] text-[13px] text-muted" title={b.items.map((i) => `${i.name}: ${i.summary}`).join("\n")}>
              {b.items.map((i) => `${i.name.split(" › ").pop()}: ${i.summary}`).join(" · ")}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
          {worst !== "ok" && (
            <span className="mr-2 text-xs text-muted" title={`Oldest since ${fmtEt(oldest.status_since)} ET`}>for {since(oldest.status_since)}</span>
          )}
          {unacked.length > 0 && (
            <IconBtn title={`Acknowledge all ${unacked.length}`} onClick={() => act.onAck(unacked)}><CheckCheck className="h-4 w-4" /></IconBtn>
          )}
          {!b.items.some((i) => i.mute) && b.info.pattern && (
            <IconBtn title={`Do not monitor ${b.info.label} (or only during set hours)`} onClick={() => act.onMute(b.items[0], b.info.pattern)}><EyeOff className="h-4 w-4" /></IconBtn>
          )}
          {allCovered && <TicketBadge tickets={groupTickets} />}
          {!allCovered && groupTickets.length > 0 && (
            <span title={`${openItems.length - untracked.length} of ${openItems.length} alerts have a ticket (expand to see which)`}
              className="mr-1 inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700 ring-1 ring-amber-200">
              <TicketCheck className="h-3.5 w-3.5" />
              {openItems.length - untracked.length} of {openItems.length}
            </span>
          )}
          {worst !== "ok" && !anyActiveMute && untracked.length > 0 && (
            <a href={asdGroupTicketUrl(b.info.label, untracked)} target="_blank" rel="noreferrer"
              title={groupTickets.length ? `Open one Service Desk ticket for the ${untracked.length} alerts without one (prefilled, you review before it is created)` : "Open one Service Desk ticket for the whole group (prefilled, you review before it is created)"}
              className="rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink">
              <TicketPlus className="h-4 w-4" />
            </a>
          )}
        </div>
      </div>
      {open && (
        <div className="divide-y divide-line border-t border-line bg-canvas/40 pl-6">
          {b.items.map((i) => <Row key={i.id} item={i} {...act} />)}
        </div>
      )}
    </div>
  );
}

function Row({
  item: i, onAck, onHistory, onMute, onChanged,
}: RowActions & { item: Item }) {
  async function unack() {
    if (!(await confirmDialog({ title: "Remove acknowledgement?", message: `${i.name} will count as an open issue again.`, confirmLabel: "Remove" }))) return;
    await api.unack(i.id);
    onChanged();
  }
  return (
    <div className={cn("grid grid-cols-[110px_120px_1fr_auto] items-start gap-4 border-l-4 px-4 py-3", BAR[i.status])}>
      <div className="pt-0.5"><StatusPill status={i.status} /></div>
      <div className="min-w-0 text-sm">
        <div className="font-medium">{i.client}</div>
        <div className="text-xs text-muted">{i.system} · {CATEGORY_LABEL[i.category] ?? i.category}</div>
      </div>
      <div className="min-w-0">
        <div className="truncate text-sm font-medium" title={i.name}>{i.name}</div>
        <div className="text-[13px] text-muted">{i.summary}</div>
        {i.status === "ok" && i.recovered && i.tickets.length > 0 && (
          <div className="mt-1 text-xs text-green-700" title={`Back to OK at ${fmtEt(i.recovered.at)} ET`}>
            Back to normal {ago(i.recovered.at)} (was {i.recovered.from === "crit" ? "critical" : i.recovered.from === "warn" ? "warning" : i.recovered.from}). Update or close the ticket.
          </div>
        )}
        {i.mute && (
          <div className="mt-1 text-xs text-violet-700">
            {i.mute.active ? "Not monitored right now" : "Monitored now"}: {i.mute.rule} ("{i.mute.pattern}", {i.mute.note})
          </div>
        )}
        {i.ack && (
          <div className="mt-1 text-xs text-sky-800">
            Acknowledged by {i.ack.by_name} {ago(i.ack.at)}: {i.ack.note}
          </div>
        )}
      </div>
      <div className="flex items-center gap-1 whitespace-nowrap">
        {i.status !== "ok" && (
          <span className="mr-2 text-xs text-muted" title={`Since ${fmtEt(i.status_since)} ET`}>for {since(i.status_since)}</span>
        )}
        {i.status !== "ok" && !i.ack && (
          <IconBtn title="Acknowledge" onClick={() => onAck([i])}><CheckCheck className="h-4 w-4" /></IconBtn>
        )}
        {i.ack && <IconBtn title="Remove acknowledgement" onClick={() => void unack()}><Undo2 className="h-4 w-4" /></IconBtn>}
        {!i.mute && (
          <IconBtn title="Do not monitor (or monitor only during set hours)" onClick={() => onMute(i)}><EyeOff className="h-4 w-4" /></IconBtn>
        )}
        {i.tickets.length > 0 && <TicketBadge tickets={uniqueTickets([i])} />}
        {i.status !== "ok" && !i.mute?.active && i.tickets.length === 0 && (
          <a href={asdTicketUrl(i)} target="_blank" rel="noreferrer" title="Open a Service Desk ticket (prefilled, you review before it is created)"
            className="rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink">
            <TicketPlus className="h-4 w-4" />
          </a>
        )}
        <IconBtn title="History (30 days)" onClick={() => onHistory(i)}><History className="h-4 w-4" /></IconBtn>
        {i.link && (
          <a href={i.link} target="_blank" rel="noreferrer" title="Open in source system"
            className="rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink">
            <ExternalLink className="h-4 w-4" />
          </a>
        )}
      </div>
    </div>
  );
}

// "A ticket already exists": number(s) on hover, click opens the newest in Service Desk.
function TicketBadge({ tickets }: { tickets: TicketRef[] }) {
  return (
    <a href={asdOpenTicketUrl(tickets[0].asd_id)} target="_blank" rel="noreferrer" title={ticketHover(tickets)}
      className="mr-1 inline-flex items-center gap-1 rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700 ring-1 ring-green-200 hover:ring-green-400">
      <TicketCheck className="h-3.5 w-3.5" />
      {tickets[0].reference || `#${tickets[0].asd_id}`}{tickets.length > 1 ? ` +${tickets.length - 1}` : ""}
    </a>
  );
}

function IconBtn({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button title={title} onClick={onClick} className="rounded-md p-1.5 text-muted hover:bg-canvas hover:text-ink">
      {children}
    </button>
  );
}
