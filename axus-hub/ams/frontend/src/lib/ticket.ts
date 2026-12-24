import type { Item } from "@/lib/api";

// Client-facing ticket text for one issue or a group. The description goes to the
// client (portal + email), so: one plain-English summary of the problem, no duplicate
// lines for the same fault seen by two tools (PRTG ping + Meraki uplink), no internal
// tool names, links or AMS jargon. Technical detail stays in AMS.

export interface TicketText { title: string; desc: string }

const fmt = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " ET";

const oldest = (items: Item[]) => items.reduce((a, b) => (a.status_since < b.status_since ? a : b)).status_since;

const KIND: Array<[RegExp, string]> = [
  [/^(FW|MX)/i, "firewall"],
  [/^(SW|MS)/i, "switch"],
  [/^(AP|MR)/i, "wireless access point"],
  [/^(CAM|MV)/i, "camera"],
  [/^(MG|LTE)/i, "cellular gateway"],
];

interface NetPart { kind: string; unit: string; wans: string[]; allWans: boolean; down: boolean; since: string }

// Parse "PCHG-CHA-NET01 › PCHG-CHA-FW01 WAN", "PCHG-CHA-FW01-WAN2 › Ping", "OBFH-MMC3 › OBFH-MMC3-FW01".
function netPart(i: Item): { site: string; part: NetPart } | null {
  const words = i.name.split(" › ").map((t) => t.trim());
  const device = [...words].reverse().find((t) => t.split(/\s/)[0].split("-").length >= 3);
  if (!device) return null;
  const [token, suffix] = [device.split(/\s/)[0], device.split(/\s/).slice(1).join(" ")];
  const seg = token.split("-");
  const site = seg[1].toUpperCase();
  const unit = seg[2].toUpperCase();
  const wanSeg = seg.slice(3).find((x) => /^WAN\d*$/i.test(x));
  const isWan = !!wanSeg || /^WAN/i.test(suffix);
  // PRTG names the WAN in the sensor ("…-FW01-WAN2 › Ping"); Meraki lists every uplink in
  // the summary ("wan1 active (…), wan2 failed (…)") and is critical only when all failed.
  const failed = [...i.summary.matchAll(/wan\s?(\d)\s+failed/gi)].map((m) => m[1]);
  const wans = !isWan ? [] : wanSeg ? [wanSeg.match(/\d+/)?.[0] ?? "?"] : failed.length ? failed : ["?"];
  const kind = isWan ? "internet connection" : KIND.find(([re]) => re.test(unit))?.[1] ?? "network device";
  return {
    site,
    part: {
      kind, unit, wans, allWans: isWan && !wanSeg && i.status === "crit",
      down: i.status === "crit" || /offline|down|failed/i.test(i.summary), since: i.status_since,
    },
  };
}

function networkText(items: Item[]): TicketText | null {
  const parsed = items.map(netPart);
  if (parsed.some((p) => !p)) return null;
  const parts = parsed.map((p) => p!.part);
  const site = parsed[0]!.site;
  const since = fmt(oldest(items));
  const devices = parts.filter((p) => p.kind !== "internet connection");
  const wans = parts.filter((p) => p.kind === "internet connection");
  const fwDown = devices.some((p) => p.kind === "firewall" && p.down);

  if (fwDown || wans.some((p) => p.allWans)) {
    const kinds = ["firewall", ...new Set(devices.filter((p) => p.down && p.kind !== "firewall").map((p) => p.kind))];
    return {
      title: `${site} site offline`,
      desc: [
        `Our monitoring shows the ${site} site has been offline since ${since}.`,
        `The site's network equipment (${kinds.join(", ")}) is not reachable, so devices at this location have no network or internet access.`,
        "We are looking into it and will update this ticket.",
      ].join("\n\n"),
    };
  }

  const lines: string[] = [];
  const wanNums = [...new Set(wans.filter((p) => p.down).flatMap((p) => p.wans))].sort();
  for (const n of wanNums) {
    const t = fmt(oldest(items.filter((_, k) => parts[k].wans.includes(n))));
    const name = n === "2" ? "The backup internet connection (WAN 2)" : n === "1" ? "The primary internet connection (WAN 1)" : "An internet connection";
    lines.push(`${name} at the ${site} site has been down since ${t}. The site is still online through its other connection.`);
  }
  const byUnit = new Map<string, NetPart>();
  for (const p of devices) if (!byUnit.has(p.unit)) byUnit.set(p.unit, p);
  for (const p of byUnit.values()) {
    lines.push(p.down
      ? `The ${p.kind} ${p.unit} at the ${site} site has been offline since ${fmt(p.since)}.`
      : `The ${p.kind} ${p.unit} at the ${site} site has been reporting a problem since ${fmt(p.since)}.`);
  }
  const title =
    lines.length > 1 ? `${site} site network issues`
    : wanNums.length ? `${site} site ${wanNums[0] === "2" ? "backup " : ""}internet connection down`
    : `${site} site ${[...byUnit.values()][0].kind} ${[...byUnit.values()][0].unit} ${[...byUnit.values()][0].down ? "offline" : "problem"}`;
  return { title, desc: [...lines, "We are looking into it and will update this ticket."].join("\n\n") };
}

// Veeam: one line per computer. Job "VM-ARMS-DENTRIX › P-ARMS-…_VM-ARMS-DENTRIX",
// alarm "Backup agent job state: P-ARMS-…_HOST-ARMS-01".
function backupText(items: Item[]): TicketText {
  const byComputer = new Map<string, { failed: boolean; msgs: Set<string>; since: string }>();
  for (const i of items) {
    const arrow = i.name.split(" › ");
    let comp = arrow.length > 1 ? arrow[0] : i.name.replace(/^[^:]*:\s*/, "");
    if (arrow.length === 1 && comp.includes("_")) comp = comp.slice(comp.lastIndexOf("_") + 1);
    const failed = i.status === "crit";
    // Job summary: "Warning, last ended … · <reason>"; alarm summary: "Warning at … : <message>".
    // Only the first sentence: the rest can name internal accounts/paths ("Login failed for user …").
    const full = i.summary.includes(" · ") ? i.summary.split(" · ").slice(1).join(" · ") : "";
    const reason = full.split(/\s+Details:|(?<=\.)\s/)[0];
    const e = byComputer.get(comp) ?? { failed: false, msgs: new Set<string>(), since: i.status_since };
    e.failed ||= failed;
    if (reason) e.msgs.add(reason.replace(/\s+$/, "").replace(/\.$/, ""));
    if (i.status_since < e.since) e.since = i.status_since;
    byComputer.set(comp, e);
  }
  const lines = [...byComputer.entries()].map(([comp, e]) =>
    `${comp}: the backup ${e.failed ? "failed" : "completed with warnings"} (since ${fmt(e.since)})${e.msgs.size ? `: ${[...e.msgs].join("; ")}` : ""}.`);
  const anyFailed = [...byComputer.values()].some((e) => e.failed);
  const comps = [...byComputer.keys()];
  return {
    title: `Backup ${anyFailed ? "failures" : "warnings"}: ${comps.join(", ")}`.slice(0, 150),
    desc: ["Our backup monitoring found the following:", ...lines, "We are looking into it and will update this ticket."].join("\n\n"),
  };
}

function genericText(items: Item[]): TicketText {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const i of items) {
    const name = i.name.split(" › ").pop()!;
    const line = `${name}: ${i.summary}`;
    if (!seen.has(i.summary)) { seen.add(i.summary); lines.push(`${line} (since ${fmt(i.status_since)})`); }
  }
  const title = items.length === 1 ? `${items[0].name.split(" › ").pop()}: ${items[0].summary}` : `${items.length} issues: ${lines[0]}`;
  return { title: title.slice(0, 150), desc: [...lines, "We are looking into it and will update this ticket."].join("\n\n") };
}

export function ticketText(items: Item[]): TicketText {
  // Backup jobs ("COMPUTER › job") and job-state alarms; other Veeam alarms read as-is.
  const isJob = (i: Item) => i.collector === "veeam-vspc" && (i.name.includes(" › ") || /job/i.test(i.name.split(":")[0]));
  if (items.every(isJob)) return backupText(items);
  if (items.every((i) => i.category === "network" || i.system === "Meraki" || i.system === "PRTG")) {
    const t = networkText(items);
    if (t) return t;
  }
  return genericText(items);
}
