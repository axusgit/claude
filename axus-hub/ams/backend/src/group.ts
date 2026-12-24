// Same grouping as the dashboard (frontend/src/lib/group.ts): keep the two in step.
export interface Item { id: string; name: string; client: string; system: string }

// Groups issues that belong to the same site/device, so one outage shows as one row:
//   Meraki "PCHG-CHA-NET01 › PCHG-CHA-FW01", PRTG "PCHG-CHA-FW01-WAN2 › Ping" → PCHG-CHA
//   Meraki "OBFH-MMC3 › OBFH-MMC3-FW01 WAN"                                → OBFH-MMC3
//   Veeam jobs/alarms of a client                                           → "ARMS · Veeam VSPC"
// The site code is the 2nd dash segment of the device name (Axus naming CLIENT-SITE-DEVICE);
// the client part is the AMS client, so BCFHC-CBW (Meraki) and BCOM-CBW (PRTG) meet as BCOM-CBW.
export interface GroupInfo {
  key: string;       // grouping key
  label: string;     // shown on the group row
  pattern: string;   // suggested "do not monitor" name match
}

export function groupInfo(i: Item): GroupInfo {
  if (i.system.startsWith("Veeam")) {
    const label = `${i.client} · ${i.system}`;
    return { key: label, label, pattern: "" };
  }
  const tokens = i.name
    .split(" › ")
    .map((t) => t.replace(/^[^:]*:\s+/, "").trim().split(/\s+/)[0] ?? "")
    .filter(Boolean);
  const seg = (t: string) => t.split("-").filter(Boolean);
  const device = [...tokens].reverse().find((t) => seg(t).length >= 3) ?? tokens.find((t) => seg(t).length >= 2);
  if (!device) return { key: `item:${i.id}`, label: i.name, pattern: i.name };
  const [first, site] = seg(device);
  const label = `${i.client.toUpperCase().replace(/\s+/g, "")}-${site.toUpperCase()}`;
  return { key: label, label, pattern: `${first}-${site}` };
}

export interface Block {
  key: string;
  info: GroupInfo;
  items: Item[];
}

// Keeps the incoming order (already sorted worst first): a group sits where its first item was.
export function groupItems<T extends Item>(items: T[]): Array<{ key: string; info: GroupInfo; items: T[] }> {
  const blocks: Array<{ key: string; info: GroupInfo; items: T[] }> = [];
  const byKey = new Map<string, { key: string; info: GroupInfo; items: T[] }>();
  for (const i of items) {
    const info = groupInfo(i);
    let b = byKey.get(info.key);
    if (!b) {
      b = { key: info.key, info, items: [] };
      byKey.set(info.key, b);
      blocks.push(b);
    }
    b.items.push(i);
  }
  return blocks;
}
