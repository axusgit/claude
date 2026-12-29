// Collector registry + in-process scheduler for pull collectors.
import { config } from "../config.js";
import { applySnapshot, recordError, registerCollector, type CollectorDef } from "../store.js";
import type { ItemInput } from "../types.js";
import { collectAws } from "./aws.js";
import { collectAzure } from "./azure.js";
import { collectPrtg } from "./prtg.js";
import { collectWeb } from "./web.js";
import { collectMail } from "./mail.js";
import { normalize3cx } from "./threecx.js";
import { normalizeMeraki, normalizeVcc, normalizeVspc } from "./push.js";
import { collectWanIp } from "../wanip.js";

type Result = { items: ItemInput[]; note: string };

interface Pull extends CollectorDef { kind: "pull"; run: () => Promise<Result>; enabled: () => boolean }
interface Push extends CollectorDef { kind: "push"; normalize: (payload: never) => Result }

export const PULL: Pull[] = [
  { name: "prtg", label: "PRTG", kind: "pull", expectedSec: 120, run: collectPrtg, enabled: () => !!config.prtg.token },
  { name: "web", label: "Web & certificates", kind: "pull", expectedSec: 180, run: collectWeb, enabled: () => true },
  { name: "aws", label: "AWS Lightsail", kind: "pull", expectedSec: 300, run: collectAws, enabled: () => !!config.aws.accessKeyId },
  { name: "azure", label: "Azure", kind: "pull", expectedSec: 300, run: collectAzure, enabled: () => !!config.azure.clientId },
  // Compares PRTG WAN ping hosts with Meraki public IPs; fixes DHCP changes (wanip.ts).
  { name: "wanip", label: "WAN IP check (PRTG vs Meraki)", kind: "pull", expectedSec: 300, run: collectWanIp, enabled: () => !!config.prtg.token },
  { name: "mail", label: "Alert emails (noc@)", kind: "pull", expectedSec: 120, run: collectMail, enabled: () => !!config.mailIngest.clientId },
];

export const PUSH: Push[] = [
  { name: "meraki", label: "Meraki", kind: "push", expectedSec: 300, normalize: normalizeMeraki as Push["normalize"] },
  { name: "veeam-vspc", label: "Veeam VSPC", kind: "push", expectedSec: 900, normalize: normalizeVspc as Push["normalize"] },
  { name: "veeam-vcc", label: "Veeam VCC", kind: "push", expectedSec: 900, normalize: normalizeVcc as Push["normalize"] },
  // From axus-mgmt01 (/root/ams/ams_3cx_relay.py, 10 AM + 4 PM): stale after 3 days.
  { name: "3cx", label: "3CX licenses", kind: "push", expectedSec: 86400, normalize: normalize3cx as Push["normalize"] },
];

const running = new Set<string>();

export async function runPull(c: Pull): Promise<void> {
  if (running.has(c.name)) return;
  running.add(c.name);
  try {
    const r = await c.run();
    await applySnapshot(c.name, r.items, r.note);
  } catch (e) {
    console.error(`[collector ${c.name}]`, e instanceof Error ? e.message : e);
    await recordError(c.name, e).catch(() => {});
  } finally {
    running.delete(c.name);
  }
}

export async function ingestPush(name: string, payload: unknown): Promise<{ items: number; changed: number; removed: number }> {
  const c = PUSH.find((p) => p.name === name);
  if (!c) throw new Error(`unknown collector ${name}`);
  const r = c.normalize(payload as never);
  const s = await applySnapshot(name, r.items, r.note);
  return { items: r.items.length, ...s };
}

export async function startCollectors(): Promise<void> {
  for (const c of [...PULL, ...PUSH]) await registerCollector(c, c.kind === "push" || (c as Pull).enabled());
  if (!config.collectorsEnabled) return;
  for (const c of PULL) {
    if (!c.enabled()) {
      console.warn(`[collector ${c.name}] not configured, skipped`);
      continue;
    }
    // Stagger first runs so they don't all hit at boot.
    const jitter = Math.floor(Math.random() * 15000);
    setTimeout(() => {
      void runPull(c);
      setInterval(() => void runPull(c), c.expectedSec * 1000);
    }, jitter);
  }
}
