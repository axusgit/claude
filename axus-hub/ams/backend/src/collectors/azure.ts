// Azure: VM power state + Resource Health per VM, and active Service Health
// issues per subscription. Uses a Reader-only service principal.
import { config } from "../config.js";
import { clientFromResource } from "../clients.js";
import { getJson, request } from "../http.js";
import { worst, type ItemInput, type Status } from "../types.js";

let cached: { token: string; exp: number } | null = null;

async function token(): Promise<string> {
  if (cached && cached.exp > Date.now() + 60_000) return cached.token;
  const a = config.azure;
  if (!a.clientId || !a.tenantId) throw new Error("Azure service principal not configured");
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: a.clientId,
    client_secret: a.clientSecret,
    scope: "https://management.azure.com/.default",
  }).toString();
  const r = await request(`https://login.microsoftonline.com/${a.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (r.status !== 200) throw new Error(`Azure token HTTP ${r.status}: ${r.body.slice(0, 200)}`);
  const j = JSON.parse(r.body) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return j.access_token;
}

async function arm<T>(path: string): Promise<T[]> {
  const t = await token();
  const out: T[] = [];
  let url: string | undefined = path.startsWith("http") ? path : `https://management.azure.com${path}`;
  let guard = 0;
  while (url && guard++ < 50) {
    const page: { value: T[]; nextLink?: string } = await getJson(url, { headers: { Authorization: `Bearer ${t}` } });
    out.push(...(page.value ?? []));
    url = page.nextLink;
  }
  return out;
}

interface Vm {
  id: string;
  name: string;
  properties: { instanceView?: { statuses?: Array<{ code: string; displayStatus?: string }> } };
}
interface Availability {
  id: string;
  properties: { availabilityState: string; summary?: string; reasonType?: string };
}
interface HealthEvent {
  name: string;
  properties: { title: string; status: string; eventType: string; level?: string; impactStartTime?: string };
}

const PORTAL = "https://portal.azure.com/#@/resource";

export async function collectAzure(): Promise<{ items: ItemInput[]; note: string }> {
  const items: ItemInput[] = [];
  let vmCount = 0;
  for (const sub of config.azure.subscriptions) {
    const vms = await arm<Vm>(
      `/subscriptions/${sub}/providers/Microsoft.Compute/virtualMachines?api-version=2024-07-01&statusOnly=true`,
    );
    vmCount += vms.length;
    let avail: Availability[] = [];
    if (vms.length) {
      avail = await arm<Availability>(
        `/subscriptions/${sub}/providers/Microsoft.ResourceHealth/availabilityStatuses?api-version=2022-10-01&$filter=${encodeURIComponent("resourceType eq 'Microsoft.Compute/virtualMachines'")}`,
      ).catch(() => []);
    }
    const availById = new Map(
      avail.map((a) => [a.id.toLowerCase().replace(/\/providers\/microsoft\.resourcehealth\/availabilitystatuses\/current$/, ""), a]),
    );

    for (const vm of vms) {
      const power = vm.properties.instanceView?.statuses?.find((s) => s.code.startsWith("PowerState/"));
      const p = power?.code.split("/")[1] ?? "unknown";
      let status: Status = p === "running" ? "ok" : p === "starting" ? "warn" : p === "unknown" ? "unknown" : "warn";
      const parts = [power?.displayStatus ?? `Power: ${p}`];
      const h = availById.get(vm.id.toLowerCase());
      if (h) {
        const s = h.properties.availabilityState;
        if (s === "Unavailable") status = worst(status, "crit");
        else if (s === "Degraded") status = worst(status, "warn");
        if (s !== "Available") parts.push(`Health: ${s}${h.properties.summary ? `, ${h.properties.summary}` : ""}`);
      }
      const rg = vm.id.split("/")[4] ?? "";
      items.push({
        key: vm.id.toLowerCase(),
        client: clientFromResource(vm.name),
        category: "cloud",
        system: "Azure",
        name: vm.name,
        status,
        summary: parts.join(" · "),
        link: `${PORTAL}${vm.id}/overview`,
        detail: { resourceGroup: rg, subscription: sub },
      });
    }

    // Active Azure-side service issues affecting this subscription.
    const events = await arm<HealthEvent>(
      `/subscriptions/${sub}/providers/Microsoft.ResourceHealth/events?api-version=2022-10-01`,
    ).catch(() => []);
    const active = events.filter((e) => e.properties.status === "Active" && e.properties.eventType === "ServiceIssue");
    if (vms.length || active.length) {
      items.push({
        key: `servicehealth:${sub}`,
        client: "Axus",
        category: "cloud",
        system: "Azure",
        name: `Service Health (${sub.slice(0, 8)})`,
        status: active.length ? "warn" : "ok",
        summary: active.length ? active.map((e) => e.properties.title).join("; ") : "No active Azure service issues",
        link: "https://portal.azure.com/#view/Microsoft_Azure_Health/AzureHealthBrowseBlade/~/serviceIssues",
        detail: null,
      });
    }
  }
  return { items, note: `${vmCount} VMs in ${config.azure.subscriptions.length} subscriptions` };
}
