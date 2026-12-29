// Open Service Desk (ASD) tickets related to an AMS issue, however the ticket was opened
// (from AMS, by a tech, from an email). Read-only: role ams_ro on the support DB, SELECT on
// a few columns of tickets/clients/users only (AMS_SUPPORT_DB_URL).
//
// A ticket is related when it is open (not closed, not archived), belongs to the same
// business, and its subject or description mentions the issue's site/device/computer:
//   "PCHG-CHA-NET01 › PCHG-CHA-FW01 WAN" → PCHG-CHA-FW01, CHA
//   "VM-ARMS-DENTRIX › P-ARMS-…"           → VM-ARMS-DENTRIX, P-ARMS-…
import pg from "pg";
import { config } from "./config.js";

// AMS client → ASD business name (same table as the frontend's Open ticket link).
export const ASD_BUSINESS: Record<string, string> = {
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

export interface AsdTicket {
  id: number;
  reference: string;
  title: string;
  description: string;
  status: string;
  business: string;
  assignee: string | null;
  created_at: string;
}

export interface Keywords { device: string[]; site: string[] }

const MIN = 3;
const SITE_MIN = 2;   // short site codes exist ("PCHG-CC-…"); they must match in UPPERCASE, see mentions()

// Words in an item's name that a ticket about it would mention.
export function itemKeywords(name: string, system: string): Keywords {
  const device = new Set<string>();
  const site = new Set<string>();
  for (const part of name.split(" › ")) {
    // "Backup agent job state: P-ARMS-…_HOST-ARMS-01" / "Cloud Connect tenant axusadmin"
    let t = part.replace(/^[^:]*:\s+/, "").trim();
    if (/^Cloud Connect tenant /i.test(t)) t = t.replace(/^Cloud Connect tenant /i, "");
    const word = t.split(/\s+/)[0] ?? "";
    if (!word) continue;
    if (system.startsWith("Veeam")) {
      if (word.length >= MIN) device.add(word);
      if (word.includes("_")) device.add(word.slice(word.lastIndexOf("_") + 1));
      continue;
    }
    if (/\.[a-z]{2,}$/i.test(word)) { device.add(word); continue; }   // web check: host name
    const seg = word.split("-").filter(Boolean);
    if (seg.length >= 2) {
      device.add(word);
      // "PCHG-CHA-FW01-WAN2" → also "PCHG-CHA-FW01"
      const wan = seg.findIndex((x) => /^WAN\d*$/i.test(x));
      if (wan >= 3) device.add(seg.slice(0, wan).join("-"));
      if (seg[1].length >= SITE_MIN && !/^NET\d*$/i.test(seg[1])) site.add(seg[1]);
    } else if (word.length >= 4 && seg.length === 1 && /\d/.test(word)) {
      device.add(word);   // run-together names like "pchgdns1"
    }
  }
  return { device: [...device].filter((d) => d.length >= MIN), site: [...site] };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Whole-word match; a site code also matches inside a device name ("CHA" in "PCHG-CHA-AP02").
// Two-letter codes ("CC") must be written in capitals, so "cc:" or "Cc" in a mail text doesn't count.
function mentions(text: string, word: string, allowDash: boolean): boolean {
  const b = allowDash ? "[^A-Za-z0-9]" : "[^A-Za-z0-9_-]";
  const flags = word.length < MIN ? "" : "i";
  return new RegExp(`(^|${b})${esc(word.length < MIN ? word.toUpperCase() : word)}($|${b})`, flags).test(text);
}

export function relatedTickets(
  item: { client: string; name: string; system: string },
  tickets: AsdTicket[],
): AsdTicket[] {
  const kw = itemKeywords(item.name, item.system);
  if (!kw.device.length && !kw.site.length) return [];
  const biz = ASD_BUSINESS[item.client]?.toLowerCase();
  return tickets.filter((t) => {
    const sameBiz = biz ? t.business.toLowerCase() === biz : false;
    const text = `${t.title}\n${t.description}`;
    // Unknown business: only an exact device name counts, in any business.
    if (!biz) return kw.device.some((d) => d.includes("-") && mentions(text, d, false));
    return sameBiz && (kw.device.some((d) => mentions(text, d, false)) || kw.site.some((s) => mentions(text, s, true)));
  });
}

// ---- reading ASD (cached; the dashboard asks every minute per open browser) ----

let pool: pg.Pool | null = null;
let cache: { at: number; tickets: AsdTicket[]; error: string | null } = { at: 0, tickets: [], error: null };
const TTL_MS = 60_000;

export async function openTickets(): Promise<{ tickets: AsdTicket[]; error: string | null }> {
  if (!config.supportDbUrl) return { tickets: [], error: "not configured" };
  if (Date.now() - cache.at < TTL_MS) return cache;
  pool ??= new pg.Pool({ connectionString: config.supportDbUrl, max: 2 });
  try {
    const r = await pool.query<AsdTicket>(
      `select t.id, coalesce(t.reference, '') as reference, t.title, coalesce(t.description, '') as description,
              t.status::text as status, c.company_name as business, u.full_name as assignee, t.created_at
       from tickets t
       join clients c on c.id = t.client_id
       left join users u on u.id = t.assigned_to_id
       where t.status::text <> 'closed' and t.archived_at is null`,
    );
    cache = { at: Date.now(), tickets: r.rows, error: null };
  } catch (e) {
    // Keep showing the last good list; say why it's stale.
    cache = { at: Date.now(), tickets: cache.tickets, error: e instanceof Error ? e.message : String(e) };
  }
  return cache;
}
