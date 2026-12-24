// AWS Lightsail: one item per instance = its state plus any metric alarm on it.
import { LightsailClient, GetInstancesCommand, GetAlarmsCommand, type Alarm, type Instance } from "@aws-sdk/client-lightsail";
import { config } from "../config.js";
import { clientFromResource } from "../clients.js";
import { worst, type ItemInput, type Status } from "../types.js";

function client(): LightsailClient {
  if (!config.aws.accessKeyId) throw new Error("AMS_AWS_ACCESS_KEY_ID not set");
  return new LightsailClient({
    region: config.aws.region,
    credentials: { accessKeyId: config.aws.accessKeyId, secretAccessKey: config.aws.secretAccessKey },
  });
}

async function all<T>(fetchPage: (token?: string) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
  const out: T[] = [];
  let token: string | undefined;
  do {
    const p = await fetchPage(token);
    out.push(...p.items);
    token = p.next;
  } while (token);
  return out;
}

export async function collectAws(): Promise<{ items: ItemInput[]; note: string }> {
  const c = client();
  const instances = await all<Instance>(async (pageToken) => {
    const r = await c.send(new GetInstancesCommand({ pageToken }));
    return { items: r.instances ?? [], next: r.nextPageToken };
  });
  const alarms = await all<Alarm>(async (pageToken) => {
    const r = await c.send(new GetAlarmsCommand({ pageToken }));
    return { items: r.alarms ?? [], next: r.nextPageToken };
  });

  const byInstance = new Map<string, Alarm[]>();
  for (const a of alarms) {
    const n = a.monitoredResourceInfo?.name ?? "";
    if (!byInstance.has(n)) byInstance.set(n, []);
    byInstance.get(n)!.push(a);
  }

  const region = config.aws.region;
  const items: ItemInput[] = instances.map((i) => {
    const name = i.name ?? "?";
    const state = i.state?.name ?? "unknown";
    let status: Status = state === "running" ? "ok" : state === "pending" || state === "rebooting" ? "warn" : "crit";
    const parts = [state === "running" ? "Running" : `State: ${state}`];
    const firing = (byInstance.get(name) ?? []).filter((a) => a.state === "ALARM");
    for (const a of firing) {
      const sev: Status = /StatusCheckFailed/i.test(a.metricName ?? "") ? "crit" : "warn";
      status = worst(status, sev);
      parts.push(`Alarm ${a.metricName}`);
    }
    const isPbx = /3cx/i.test(name);
    return {
      key: name,
      client: clientFromResource(name),
      category: isPbx ? "phones" : "cloud",
      system: "AWS Lightsail",
      name,
      status,
      summary: parts.join(", ") + (i.publicIpAddress ? ` · ${i.publicIpAddress}` : ""),
      link: `https://lightsail.aws.amazon.com/ls/webapp/${region}/instances/${encodeURIComponent(name)}/metrics`,
      detail: {
        ip: i.publicIpAddress,
        bundle: i.bundleId,
        alarms: (byInstance.get(name) ?? []).map((a) => ({ metric: a.metricName, state: a.state })),
      },
    };
  });
  return { items, note: `${instances.length} instances, ${alarms.length} alarms` };
}
