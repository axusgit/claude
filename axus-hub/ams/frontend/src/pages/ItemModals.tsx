import { useEffect, useState } from "react";
import { api, STATUS_LABEL, type Item, type ItemEvent, type Status } from "@/lib/api";
import { Button, Input, Modal, Textarea } from "@/components/ui";
import { Dot } from "@/components/status";
import { cn, fmtEt } from "@/lib/utils";

export function AckModal({ items, onClose, onDone }: { items: Item[]; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      for (const it of items) await api.ack(it.id, note);
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }
  return (
    <Modal title={items.length > 1 ? `Acknowledge ${items.length} issues` : "Acknowledge issue"} onClose={onClose} width="max-w-lg">
      <div className="mb-3 max-h-40 overflow-auto text-sm">
        {items.map((it) => (
          <div key={it.id} className="mb-1">
            <div className="font-medium">{it.client} · {it.name}</div>
            <div className="text-muted">{it.summary}</div>
          </div>
        ))}
      </div>
      <p className="mb-2 text-xs text-muted">
        It stays listed under Acknowledged and drops out of the alarm count. It comes back
        automatically if it gets worse, and the acknowledgement clears when it recovers.
      </p>
      <Textarea rows={3} autoFocus placeholder="Note, e.g. 'Known ISP outage, ticket T-1234'"
        value={note} onChange={(e) => setNote(e.target.value)} />
      {err && <div className="mt-2 text-sm text-red-600">{err}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => void save()} disabled={busy || !note.trim()}>Acknowledge</Button>
      </div>
    </Modal>
  );
}

export function HistoryModal({ item, onClose }: { item: Item; onClose: () => void }) {
  const [events, setEvents] = useState<ItemEvent[] | null>(null);
  useEffect(() => {
    api.events(item.id).then((r) => setEvents(r.events)).catch(() => setEvents([]));
  }, [item.id]);
  return (
    <Modal title="Status history, last 30 days" onClose={onClose} width="max-w-2xl">
      <div className="mb-3 text-sm">
        <div className="font-medium">{item.client} · {item.name}</div>
        <div className="text-xs text-muted">First seen {fmtEt(item.first_seen)} ET</div>
      </div>
      <div className="max-h-[55vh] overflow-auto rounded-lg border border-line">
        {events === null ? (
          <div className="p-4 text-sm text-muted">Loading</div>
        ) : events.length === 0 ? (
          <div className="p-4 text-sm text-muted">No status changes recorded.</div>
        ) : (
          <table className="w-full text-sm">
            <tbody>
              {events.map((e, idx) => (
                <tr key={idx} className="border-t border-line first:border-t-0">
                  <td className="whitespace-nowrap px-3 py-2 text-muted">{fmtEt(e.at)}</td>
                  <td className="whitespace-nowrap px-3 py-2">
                    <span className="inline-flex items-center gap-1.5">
                      {e.new_status in STATUS_LABEL && <Dot status={e.new_status as Status} />}
                      {STATUS_LABEL[e.new_status as Status] ?? e.new_status}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-[13px] text-muted">{e.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="mt-4 flex justify-end"><Button variant="outline" onClick={onClose}>Close</Button></div>
    </Modal>
  );
}

// "Do not monitor": a rule matching every item whose name contains the text, so one rule
// can cover a whole device (e.g. "OBFH-MMC3" = the bus firewall, its WAN links, its sensors).
export function MuteModal({ item, initial, items, onClose, onDone }: { item: Item; initial?: string; items: Item[]; onClose: () => void; onDone: () => void }) {
  // Default: the device-looking part of the name ("PCHG-CHA-FW01-WAN2 › Ping" → PCHG-CHA-FW01-WAN2).
  const [pattern, setPattern] = useState(() => {
    if (initial) return initial;
    const parts = item.name.split(" › ").map((t) => t.split(" ")[0]);
    return [...parts].reverse().find((t) => t.split("-").length >= 3) ?? parts[0];
  });
  const [note, setNote] = useState("");
  const [mode, setMode] = useState<"always" | "hours">("hours");
  const [start, setStart] = useState("07:00");
  const [end, setEnd] = useState("19:00");
  const [weekdays, setWeekdays] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const p = pattern.trim().toLowerCase();
  const matches = p.length >= 3 ? items.filter((i) => i.name.toLowerCase().includes(p)) : [];
  async function save() {
    setBusy(true);
    try {
      await api.mute({ pattern: pattern.trim(), note, mode, start_hm: start, end_hm: end, weekdays_only: weekdays });
      onDone();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }
  return (
    <Modal title="Do not monitor" onClose={onClose} width="max-w-xl">
      <p className="mb-3 text-xs text-muted">
        Matching items are left out of the counts, the overall status and the morning email,
        and are listed under "Not monitored". Their status keeps being recorded.
      </p>
      <label className="mb-1 block text-sm font-medium">Items whose name contains</label>
      <Input value={pattern} onChange={(e) => setPattern(e.target.value)} />
      <div className="mt-1.5 max-h-32 overflow-auto rounded-md border border-line bg-canvas px-2.5 py-1.5 text-xs">
        {matches.length === 0 ? <span className="text-muted">No items match</span> : (
          <>
            <div className="mb-0.5 font-medium">{matches.length} item{matches.length === 1 ? "" : "s"}:</div>
            {matches.slice(0, 30).map((i) => <div key={i.id} className="truncate text-muted">{i.client} · {i.system} · {i.name}</div>)}
            {matches.length > 30 && <div className="text-muted">and {matches.length - 30} more</div>}
          </>
        )}
      </div>

      <div className="mt-4 space-y-2 text-sm">
        <label className="flex items-center gap-2">
          <input type="radio" checked={mode === "hours"} onChange={() => setMode("hours")} />
          Monitor only between
          <Input type="time" className="w-36" value={start} onChange={(e) => setStart(e.target.value)} disabled={mode !== "hours"} />
          and
          <Input type="time" className="w-36" value={end} onChange={(e) => setEnd(e.target.value)} disabled={mode !== "hours"} />
          ET
        </label>
        <label className={cn("ml-6 flex items-center gap-2", mode !== "hours" && "opacity-50")}>
          <input type="checkbox" checked={weekdays} disabled={mode !== "hours"} onChange={(e) => setWeekdays(e.target.checked)} />
          Weekdays only (not monitored Saturday and Sunday)
        </label>
        <label className="flex items-center gap-2">
          <input type="radio" checked={mode === "always"} onChange={() => setMode("always")} />
          Never monitor
        </label>
      </div>

      <label className="mb-1 mt-4 block text-sm font-medium">Note</label>
      <Textarea rows={2} placeholder="e.g. 'Mobile clinic bus, powered off at night'" value={note} onChange={(e) => setNote(e.target.value)} />
      {err && <div className="mt-2 text-sm text-red-600">{err}</div>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => void save()} disabled={busy || !note.trim() || matches.length === 0}>Save rule</Button>
      </div>
    </Modal>
  );
}
