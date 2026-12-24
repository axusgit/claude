import type { Item, TicketRef } from "@/lib/api";
import { fmtEt } from "@/lib/utils";
import { ticketText } from "@/lib/ticket";

// Opens a prefilled "New Ticket" form in the Service Desk staff console. Nothing is
// created until the tech reviews it and clicks Create there. ASD reads these params in
// openFromLink() (axus-hub/support/frontend/static/staff.js).
const ASD_STAFF = "https://service.axustechnologies.com/staff";

// AMS client name → exact ASD business name. Unlisted clients open with Business blank.
const ASD_BUSINESS: Record<string, string> = {
  Axus: "Axus Technologies",
  PCHG: "Premier HealthCare Group (PCHG)",
  PCHC: "Providence Community Health Centers (PCHC)",
  BCOM: "BCOM",
  Beacon: "Beacon Vet",
  OBFH: "Orange Blossom Family Health",
  Camillus: "Cammillus Health Concern",
  CHNWF: "Community Health Northwest Florida",
  HSCMD: "HSCMD",
  FCHC: "Family Care Health Centers",
  ARMS: "Alabama Regional Medical Services",
  ESO: "Elite Spine & Orthopedics",
  Teledent: "Tele-Dent",
  JTCHS: "Health Choice Network",
  GTVDDS: "Gretel Viera DDS",
  "Evara Health": "Evara Health",
};

// The description is client-facing: a plain summary built by ticketText() (one line per
// real problem, no tool names, no internal links). Details stay in AMS.
function url(items: Item[]): string {
  const t = ticketText(items);
  const q = new URLSearchParams({
    new: "1",
    title: t.title,
    desc: t.desc,
    priority: items.some((i) => i.status === "crit") ? "high" : "medium",
    origin: "monitoring",
  });
  const biz = ASD_BUSINESS[items[0].client];
  if (biz) q.set("business", biz);
  return `${ASD_STAFF}?${q.toString()}`;
}

export function asdOpenTicketUrl(asdId: number): string {
  return `${ASD_STAFF}?open=${asdId}`;
}

// One ticket for a whole group (e.g. every issue at PCHG-CHA).
export function asdGroupTicketUrl(_label: string, items: Item[]): string {
  return url(items);
}

export function asdTicketUrl(i: Item): string {
  return url([i]);
}

// Unique tickets across items, newest first, and the hover text for the badge.
export function uniqueTickets(items: Item[]): TicketRef[] {
  const m = new Map<number, TicketRef>();
  for (const i of items) for (const t of i.tickets ?? []) if (!m.has(t.asd_id)) m.set(t.asd_id, t);
  return [...m.values()].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

export function ticketHover(ts: TicketRef[]): string {
  const st = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  return ts.map((t) =>
    `${t.reference || `#${t.asd_id}`} · ${st(t.status)} · ${t.assignee ? `assigned to ${t.assignee}` : "unassigned"}\n` +
    `"${t.title}" (opened ${fmtEt(t.created_at)} ET)`,
  ).join("\n\n") + `\n\nClick to open${ts.length > 1 ? " the newest" : ""} in Service Desk`;
}
