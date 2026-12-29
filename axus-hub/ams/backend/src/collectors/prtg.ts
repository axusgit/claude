// PRTG: every sensor, grouped under its top-level client group.
// Layout convention: Root > CLIENT > SITE > Circuit(s) > device > sensor.
import { config } from "../config.js";
import { clientFromResource, clientName, isClientSpecific } from "../clients.js";
import { getJson, stripHtml } from "../http.js";
import type { Category, ItemInput, Status } from "../types.js";

interface Group { objid: number; name: string; parentid: number }
interface Device { objid: number; device: string; parentid: number; host: string }
interface Sensor {
  objid: number; sensor: string; device: string; parentid: number; status: string;
  status_raw: number; message_raw?: string; message: string; downtimesince?: string; downtimesince_raw?: number | string; type: string; lastvalue?: string;
}

// PRTG status_raw → AMS status. Paused sensors are skipped (counted in the note).
// "Unusual" is PRTG's statistical hint (traffic lower than usual...), not a
// fault, so it stays green with the hint in the summary.
function mapStatus(raw: number): Status | "skip" {
  switch (raw) {
    case 3: return "ok"; // Up
    case 10: return "ok"; // Unusual
    case 4: return "warn"; // Warning
    case 5: case 14: return "crit"; // Down, Down (partial)
    case 13: return "crit"; // Down (acknowledged in PRTG)
    case 7: case 8: case 9: case 11: case 12: return "skip"; // paused / not licensed
    default: return "unknown"; // Unknown, Collecting
  }
}

function categoryFor(top: string, s: Sensor): Category {
  const t = top.toLowerCase();
  if (t === "3cx") return "phones";
  if (t === "veeam") return "backups";
  if (t.includes("website")) return "apps";
  if (/probe|core health|system health/i.test(s.type)) return "monitoring";
  return "network";
}

// The top-level group names the client, but a device named for a client (e.g.
// "PCHGDNS2" under an Axus group, or anything under "Under Monitoring") wins.
function pickClient(top: string, device: string): string {
  const byDevice = clientFromResource(device);
  if (isClientSpecific(byDevice)) return byDevice;
  return /under monitoring/i.test(top) ? byDevice : clientName(top);
}

// PRTG's downtimesince_raw = seconds the sensor has been down (blank when up).
function downSince(sn: Sensor): string | null {
  const secs = Number(sn.downtimesince_raw);
  if (!sn.downtimesince_raw || !Number.isFinite(secs) || secs <= 0) return null;
  return new Date(Date.now() - secs * 1000).toISOString();
}

export async function collectPrtg(): Promise<{ items: ItemInput[]; note: string }> {
  if (!config.prtg.token) throw new Error("PRTG_API_TOKEN not set");
  const base = `${config.prtg.url}/api/table.json?apitoken=${encodeURIComponent(config.prtg.token)}&count=50000&output=json`;
  const opts = { insecure: true, timeoutMs: 30000 };
  const [g, d, s] = await Promise.all([
    getJson<{ groups: Group[] }>(`${base}&content=groups&columns=objid,name,parentid`, opts),
    getJson<{ devices: Device[] }>(`${base}&content=devices&columns=objid,device,parentid,host`, opts),
    getJson<{ sensors: Sensor[] }>(
      `${base}&content=sensors&columns=objid,sensor,device,parentid,status,status_raw,message,downtimesince,type,lastvalue`,
      opts,
    ),
  ]);
  const groups = new Map(g.groups.map((x) => [x.objid, x]));
  const devices = new Map(d.devices.map((x) => [x.objid, x]));

  // Walk up to the group whose parent is the root (id 0) or a probe (id 1).
  function path(groupId: number): string[] {
    const out: string[] = [];
    let cur = groups.get(groupId);
    let guard = 0;
    while (cur && guard++ < 20) {
      if (cur.objid === 0 || cur.objid === 1) break;
      out.unshift(cur.name);
      cur = groups.get(cur.parentid);
    }
    return out;
  }

  let paused = 0;
  const items: ItemInput[] = [];
  for (const sn of s.sensors) {
    const st = mapStatus(sn.status_raw);
    if (st === "skip") { paused++; continue; }
    const dev = devices.get(sn.parentid);
    const p = dev ? path(dev.parentid) : [];
    const top = p[0] ?? "Axus";
    const site = p.length > 1 ? p[1] : "";
    const msg = stripHtml(sn.message);
    const down = sn.downtimesince && st !== "ok" ? ` (down ${sn.downtimesince})` : "";
    const name = `${dev?.device ?? sn.device} › ${sn.sensor}`;
    items.push({
      key: String(sn.objid),
      client: pickClient(top, dev?.device ?? sn.device),
      category: categoryFor(top, sn),
      system: "PRTG",
      name,
      status: st,
      summary: st === "ok"
        ? (sn.status_raw === 10 ? `Unusual: ${msg}` : (sn.lastvalue ? `Up, ${sn.lastvalue}` : "Up"))
        : `${sn.status}: ${msg}${down}`,
      link: `${config.prtg.url}/sensor.htm?id=${sn.objid}`,
      detail: { site, host: dev?.host, type: sn.type, path: p.join(" / "), device_id: sn.parentid },
      since: downSince(sn),
    });
  }
  return { items, note: `${items.length} sensors, ${paused} paused` };
}
