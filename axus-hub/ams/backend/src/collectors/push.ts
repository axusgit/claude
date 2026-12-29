// Normalizers for push relays. Relays send the RAW API data they read; all the
// interpretation lives here so it is versioned and tested with the app.
import { clientName } from "../clients.js";
import { fmtEt } from "../http.js";
import { worst, type ItemInput, type Status } from "../types.js";

// ---------------------------------------------------------------- Meraki ----
interface MerakiOrg {
  id: string;
  name: string;
  networks: Array<{ id: string; name: string; url?: string }>;
  devices: Array<{
    serial: string; name?: string; model?: string; productType?: string; status: string;
    networkId?: string; lastReportedAt?: string; publicIp?: string; lanIp?: string;
  }>;
  uplinks: Array<{
    serial: string; model?: string; networkId?: string;
    uplinks: Array<{ interface: string; status: string; publicIp?: string; ipAssignedBy?: string }>;
  }>;
  // GET /organizations/{id}/licenses/overview (co-term orgs)
  license?: { status?: string; expirationDate?: string; licensedDeviceCounts?: Record<string, number> } | null;
  licenseError?: string;
  error?: string;
}

const DAY = 24 * 3600_000;

// Device model → its co-term license key: "MX68CW-NA" → MX68CW, "MS130-24P" → MS130-24,
// "MG41E" → MG41, any AP → wireless.
export function licenseKey(model: string, productType: string | undefined, licensed: Record<string, number>): string {
  const m = model.toUpperCase().replace(/-(NA|WW|HW|EU|US|UK|AU)$/, "");
  if (productType === "wireless" || /^(MR|CW9)/.test(m)) return "wireless";
  if (licensed[m] !== undefined) return m;
  const base = m.replace(/(?<=\d)[A-Z]{1,2}$/, ""); // P / X / E variants share a license
  return licensed[base] !== undefined ? base : m;
}

// Co-term license: expiry date + licensed count per model ("wireless" = all APs),
// compared with the devices actually claimed into networks.
export function merakiLicense(org: MerakiOrg, now = Date.now()): ItemInput | null {
  const client = clientName(org.name);
  const base = { key: `lic:${org.id}`, client, category: "network" as const, system: "Meraki", name: `${org.name} license`,
    link: `https://dashboard.meraki.com/o/${org.id}/manage/dashboard/license_info` };
  if (org.licenseError) return { ...base, status: "unknown", summary: `License info unavailable: ${org.licenseError}` };
  const lic = org.license;
  if (!lic) return null;
  const licensed = lic.licensedDeviceCounts ?? {};
  const inUse: Record<string, number> = {};
  for (const d of org.devices ?? []) {
    if (!d.networkId) continue;
    const k = licenseKey(d.model ?? "", d.productType, licensed);
    inUse[k] = (inUse[k] ?? 0) + 1;
  }
  const short = Object.entries(inUse).filter(([k, n]) => n > (licensed[k] ?? 0))
    .map(([k, n]) => `${k} ${n} in use / ${licensed[k] ?? 0} licensed`);
  const exp = lic.expirationDate ? Date.parse(lic.expirationDate) : NaN; // "Nov 23, 2029 UTC"
  const days = Number.isFinite(exp) ? Math.floor((exp - now) / DAY) : null;
  const expTxt = Number.isFinite(exp) ? new Date(exp).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }) : "unknown";
  let status: Status = "ok";
  const parts: string[] = [];
  const st = lic.status ?? "unknown";
  if (/expired/i.test(st) || (days !== null && days < 0)) { status = "crit"; parts.push(`License EXPIRED ${expTxt}`); }
  else {
    if (days !== null && days <= 30) status = "crit";
    else if (days !== null && days <= 90) status = "warn";
    parts.push(`${st === "OK" ? "OK" : st} · expires ${expTxt}${days !== null && days <= 90 ? ` (${days} days)` : ""}`);
    if (st !== "OK") status = worst(status, "warn");
  }
  // Meraki's own status is the authority (warm-spare MXs need no license of their own,
  // so a raw count can look short when it isn't); the count comparison is shown only
  // when Meraki says the org is not compliant.
  if (short.length && st !== "OK") parts.push(`Short: ${short.join(", ")}`);
  const total = (re: RegExp) => Object.entries(licensed).filter(([k]) => re.test(k)).reduce((a, [, n]) => a + n, 0);
  const counts = [["wireless", /^wireless$/], ["MX", /^(MX|VMX|Z)/], ["MS", /^MS/], ["MG", /^MG/], ["MV", /^MV/]]
    .map(([l, re]) => [l, total(re as RegExp)] as const).filter(([, n]) => n > 0).map(([l, n]) => `${n} ${l}`);
  if (counts.length) parts.push(`licensed: ${counts.join(", ")}`);
  return { ...base, status, summary: parts.join(" · "),
    detail: { expirationDate: lic.expirationDate, status: st, licensed, inUse, daysLeft: days } };
}

export function normalizeMeraki(p: { orgs: MerakiOrg[] }): { items: ItemInput[]; note: string } {
  const items: ItemInput[] = [];
  let dormant = 0;
  for (const org of p.orgs ?? []) {
    const client = clientName(org.name);
    const nets = new Map((org.networks ?? []).map((n) => [n.id, n]));
    if (org.error) {
      items.push({
        key: `org:${org.id}`, client, category: "network", system: "Meraki", name: `${org.name} (API)`,
        status: "unknown", summary: `Meraki API error: ${org.error}`, link: "https://dashboard.meraki.com/", detail: null,
      });
      continue;
    }
    const li = merakiLicense(org);
    if (li) items.push(li);
    const nameBySerial = new Map<string, string>();
    for (const d of org.devices ?? []) {
      if (d.status === "dormant") { dormant++; continue; }
      const net = d.networkId ? nets.get(d.networkId) : undefined;
      const status: Status = d.status === "online" ? "ok" : d.status === "alerting" ? "warn" : d.status === "offline" ? "crit" : "unknown";
      const label = d.name || `${d.model ?? "device"} ${d.serial}`;
      nameBySerial.set(d.serial, label);
      const since = d.status === "offline" && d.lastReportedAt ? ` since ${fmtEt(d.lastReportedAt)}` : "";
      items.push({
        key: `dev:${d.serial}`,
        client,
        category: "network",
        system: "Meraki",
        name: `${net?.name ?? org.name} › ${label}`,
        status,
        summary: `${d.status[0].toUpperCase()}${d.status.slice(1)}${since} · ${d.model ?? ""}${d.lanIp ? ` · ${d.lanIp}` : ""}`,
        link: net?.url ?? "https://dashboard.meraki.com/",
        detail: { serial: d.serial, model: d.model, productType: d.productType, network: net?.name },
        since: d.status === "offline" ? d.lastReportedAt ?? null : null,
      });
    }
    // WAN uplinks per appliance: failed uplinks are a warning, all failed is critical.
    for (const a of org.uplinks ?? []) {
      const used = (a.uplinks ?? []).filter((u) => u.status !== "not connected");
      if (!used.length) continue;
      const failed = used.filter((u) => u.status === "failed");
      const status: Status = failed.length === 0 ? "ok" : failed.length === used.length ? "crit" : "warn";
      const net = a.networkId ? nets.get(a.networkId) : undefined;
      items.push({
        key: `wan:${a.serial}`,
        client,
        category: "network",
        system: "Meraki",
        name: `${net?.name ?? org.name} › ${nameBySerial.get(a.serial) ?? a.serial} WAN`,
        status,
        summary: used.map((u) => `${u.interface} ${u.status}${u.publicIp ? ` (${u.publicIp})` : ""}`).join(", "),
        link: net?.url ?? "https://dashboard.meraki.com/",
        detail: {
          serial: a.serial,
          // ipAssignedBy: "dhcp" | "static" (wanip.ts only checks DHCP WANs)
          uplinks: used.map((u) => ({ interface: u.interface, status: u.status, publicIp: u.publicIp ?? null, ipAssignedBy: u.ipAssignedBy ?? null })),
        },
      });
    }
  }
  return { items, note: `${(p.orgs ?? []).length} orgs, ${dormant} dormant devices skipped` };
}

// ------------------------------------------------------------ Veeam VSPC ----
const VSPC_URL = "https://vspc.axusbackups.com:1280/";

interface VspcPayload {
  companies: Array<{ instanceUid: string; name: string }>;
  jobs: Array<{
    instanceUid: string; name?: string; backupAgentUid?: string; organizationUid?: string; status?: string;
    lastRun?: string; lastEndTime?: string; nextRun?: string; isEnabled?: boolean; failureMessage?: string | null;
    backupPolicyFailureMessage?: string | null;
  }>;
  agents: Array<{
    instanceUid: string; name: string; organizationUid?: string; status?: string; managementAgentStatus?: string;
    versionStatus?: string;
  }>;
  alarms: Array<{
    instanceUid: string; alarmTemplateUid?: string;
    object?: { type?: string; organizationUid?: string; computerName?: string; objectName?: string };
    lastActivation?: { time?: string; status?: string; message?: string };
  }>;
  templates?: Array<{ instanceUid: string; name: string }>;
  now?: string;
}

function hoursAgo(iso: string | undefined, now: number): number | null {
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? (now - t) / 3600000 : null;
}

export function normalizeVspc(p: VspcPayload): { items: ItemInput[]; note: string } {
  const now = p.now ? new Date(p.now).getTime() : Date.now();
  const org = new Map((p.companies ?? []).map((c) => [c.instanceUid, clientName(c.name)]));
  const agentName = new Map((p.agents ?? []).map((a) => [a.instanceUid, a.name]));
  const tmpl = new Map((p.templates ?? []).map((t) => [t.instanceUid, t.name]));
  const items: ItemInput[] = [];

  for (const j of p.jobs ?? []) {
    if (j.isEnabled === false) continue;
    const s = (j.status ?? "None").toLowerCase();
    let status: Status = s === "success" || s === "running" ? "ok" : s === "warning" ? "warn" : s === "failed" ? "crit" : "unknown";
    let summary = `${j.status ?? "Never run"}${j.lastEndTime ? `, last ended ${fmtEt(j.lastEndTime)}` : ""}`;
    // A new job that has not had its first scheduled run yet is fine, not "no data".
    if (status === "unknown" && !j.lastRun && !j.lastEndTime && j.nextRun) {
      status = "ok";
      summary = `Not run yet, first run ${fmtEt(j.nextRun)}`;
    }
    const fail = j.failureMessage || j.backupPolicyFailureMessage;
    if (fail && status !== "ok") summary += ` · ${fail}`;
    // A scheduled run that should have happened over 6 hours ago but didn't.
    const late = hoursAgo(j.nextRun, now);
    if (late !== null && late > 6 && s !== "running") {
      status = worst(status, "warn");
      summary += ` · missed schedule (was due ${fmtEt(j.nextRun)})`;
    }
    const comp = j.backupAgentUid ? agentName.get(j.backupAgentUid) : undefined;
    items.push({
      key: `job:${j.instanceUid}`,
      client: org.get(j.organizationUid ?? "") ?? "Axus",
      category: "backups",
      system: "Veeam VSPC",
      name: `${comp ? `${comp} › ` : ""}${j.name ?? j.instanceUid}`,
      status,
      summary,
      link: VSPC_URL,
      detail: { lastRun: j.lastRun, nextRun: j.nextRun },
    });
  }

  for (const a of p.agents ?? []) {
    const m = (a.managementAgentStatus ?? "").toLowerCase();
    const status: Status = m === "healthy" ? "ok" : m === "warning" ? "warn" : m === "" ? "unknown" : "crit";
    items.push({
      key: `agent:${a.instanceUid}`,
      client: org.get(a.organizationUid ?? "") ?? "Axus",
      category: "backups",
      system: "Veeam VSPC",
      name: `${a.name} (agent)`,
      status,
      summary: `Agent ${a.managementAgentStatus ?? "?"}${a.versionStatus && a.versionStatus !== "UpToDate" ? `, version ${a.versionStatus}` : ""}`,
      link: VSPC_URL,
      detail: null,
    });
  }

  // Alarms that are still firing (not Resolved/Acknowledged/Info).
  for (const al of p.alarms ?? []) {
    const st = al.lastActivation?.status ?? "";
    if (!/^(error|warning)$/i.test(st)) continue;
    const name = tmpl.get(al.alarmTemplateUid ?? "") ?? "Alarm";
    items.push({
      key: `alarm:${al.instanceUid}`,
      client: org.get(al.object?.organizationUid ?? "") ?? "Axus",
      category: "backups",
      system: "Veeam VSPC",
      name: `${name}: ${al.object?.objectName ?? al.object?.computerName ?? ""}`,
      status: /error/i.test(st) ? "crit" : "warn",
      summary: `${st} at ${fmtEt(al.lastActivation?.time)}: ${(al.lastActivation?.message ?? "").trim()}`,
      since: al.lastActivation?.time ?? null,
      link: VSPC_URL,
      detail: null,
    });
  }
  return { items, note: `${(p.jobs ?? []).length} jobs, ${(p.agents ?? []).length} agents, ${(p.alarms ?? []).length} alarms` };
}

// ------------------------------------------------------------- Veeam VCC ----
interface VccPayload {
  tenants: Array<{ name: string; enabled: boolean; lastActive?: string | null; lastResult?: string | null }>;
  repos: Array<{ name: string; type: string; free: number; total: number }>;
  configBackup?: { lastResult?: string; lastRun?: string | null };
  now?: string;
}

// Cloud Connect tenant with no activity: warn after 7 days (Andy 12/28; was 2 days, too noisy).
const STALE_TENANT_HOURS = 7 * 24;

export function normalizeVcc(p: VccPayload): { items: ItemInput[]; note: string } {
  const now = p.now ? new Date(p.now).getTime() : Date.now();
  const items: ItemInput[] = [];
  for (const t of p.tenants ?? []) {
    if (!t.enabled) continue;
    const r = (t.lastResult ?? "").toLowerCase();
    let status: Status = r === "success" ? "ok" : r === "warning" ? "warn" : r === "failed" ? "crit" : "unknown";
    let summary = `Last result ${t.lastResult ?? "none"}, last active ${t.lastActive ? fmtEt(t.lastActive) : "never"}`;
    const age = hoursAgo(t.lastActive ?? undefined, now);
    if (age === null || age > STALE_TENANT_HOURS) {
      status = worst(status, "warn");
      summary += ` · no activity in ${age === null ? "ever" : `${Math.round(age / 24)} days`}`;
    }
    items.push({
      key: `tenant:${t.name.toLowerCase()}`,
      client: clientName(t.name.replace(/admin$/i, "")),
      category: "backups",
      system: "Veeam VCC",
      name: `Cloud Connect tenant ${t.name}`,
      status,
      summary,
      link: null,
      detail: null,
    });
  }
  for (const r of p.repos ?? []) {
    if (!(r.total > 0)) continue; // object storage without a capacity figure
    const pct = (r.free / r.total) * 100;
    const status: Status = pct < 10 ? "crit" : pct < 20 ? "warn" : "ok";
    const gb = (n: number) => `${Math.round(n / 1024 ** 3)} GB`;
    items.push({
      key: `repo:${r.name.toLowerCase()}`,
      client: clientName((r.name.match(/^[pbs]-([a-z]+)-/i)?.[1]) ?? "Axus"),
      category: "backups",
      system: "Veeam VCC",
      name: `Repository ${r.name}`,
      status,
      summary: `${pct.toFixed(0)}% free (${gb(r.free)} of ${gb(r.total)})`,
      link: null,
      detail: { type: r.type },
    });
  }
  if (p.configBackup) {
    const r = (p.configBackup.lastResult ?? "").toLowerCase();
    items.push({
      key: "configbackup",
      client: "Axus",
      category: "backups",
      system: "Veeam VCC",
      name: "VCC configuration backup",
      status: r === "success" ? "ok" : r === "warning" ? "warn" : r === "failed" ? "crit" : "unknown",
      summary: `Last result ${p.configBackup.lastResult ?? "none"}${p.configBackup.lastRun ? ` at ${fmtEt(p.configBackup.lastRun)}` : ""}`,
      link: null,
      detail: null,
    });
  }
  return { items, note: `${(p.tenants ?? []).length} tenants, ${(p.repos ?? []).length} repositories` };
}
