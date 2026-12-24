import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMeraki, normalizeVcc, normalizeVspc } from "./push.js";
import { clientFromResource, clientName } from "../clients.js";
import { collectorHealth } from "../store.js";

test("client names normalize across systems", () => {
  assert.equal(clientName("BEACON VET"), "Beacon");
  assert.equal(clientName("CHC"), "Camillus");
  assert.equal(clientName("Premier Community HealthCare"), "PCHG");
  assert.equal(clientName("Axus Office 1"), "Axus");
  assert.equal(clientName("NewCo"), "NEWCO");
  assert.equal(clientFromResource("pchg-3cx-va"), "PCHG");
  assert.equal(clientFromResource("empower-u-3cx-va"), "Empower U");
  assert.equal(clientFromResource("axususeast2srv1"), "Axus");
  assert.equal(clientFromResource("PCHG-AZUAXUS-FW01"), "PCHG");
  assert.equal(clientFromResource("pchgdns2"), "PCHG");
  assert.equal(clientFromResource("hscmd-ckt1"), "HSCMD");
});

test("meraki: offline=crit, alerting=warn, dormant skipped, WAN failover=warn", () => {
  const r = normalizeMeraki({
    orgs: [{
      id: "1", name: "Beacon Veterinary",
      networks: [{ id: "N1", name: "RIV", url: "https://x/riv" }],
      devices: [
        { serial: "A", name: "RIV-FW01", status: "online", networkId: "N1", model: "MX68" },
        { serial: "B", name: "RIV-AP1", status: "offline", networkId: "N1", lastReportedAt: "2026-12-22T10:00:00Z" },
        { serial: "C", name: "RIV-SW1", status: "alerting", networkId: "N1" },
        { serial: "D", name: "spare", status: "dormant" },
      ],
      uplinks: [{ serial: "A", networkId: "N1", uplinks: [
        { interface: "wan1", status: "active" }, { interface: "wan2", status: "failed" }, { interface: "cellular", status: "not connected" },
      ] }],
    }],
  });
  const by = Object.fromEntries(r.items.map((i) => [i.key, i]));
  assert.equal(by["dev:A"].status, "ok");
  assert.equal(by["dev:B"].status, "crit");
  assert.equal(by["dev:C"].status, "warn");
  assert.equal(by["dev:D"], undefined);
  assert.equal(by["wan:A"].status, "warn");
  assert.equal(by["wan:A"].client, "Beacon");
  assert.match(by["wan:A"].name, /RIV-FW01 WAN/);
});

test("vspc: failed job crit, missed schedule warn, disabled skipped, resolved alarm skipped", () => {
  const now = "2026-12-23T12:00:00Z";
  const r = normalizeVspc({
    now,
    companies: [{ instanceUid: "o1", name: "FCHC" }],
    agents: [{ instanceUid: "ag1", name: "FCSTL-HH-FIL-VM", organizationUid: "o1", managementAgentStatus: "Healthy" }],
    jobs: [
      { instanceUid: "j1", name: "Daily", backupAgentUid: "ag1", organizationUid: "o1", status: "Failed", failureMessage: "disk full", nextRun: "2026-12-23T23:00:00Z" },
      { instanceUid: "j2", name: "Late", organizationUid: "o1", status: "Success", nextRun: "2026-12-22T23:00:00Z" },
      { instanceUid: "j3", name: "Off", status: "Failed", isEnabled: false },
    ],
    alarms: [
      { instanceUid: "a1", object: { organizationUid: "o1", objectName: "x" }, lastActivation: { status: "Resolved" } },
      { instanceUid: "a2", object: { organizationUid: "o1", objectName: "y" }, lastActivation: { status: "Error", message: "boom" } },
    ],
  });
  const by = Object.fromEntries(r.items.map((i) => [i.key, i]));
  assert.equal(by["job:j1"].status, "crit");
  assert.equal(by["job:j1"].client, "FCHC");
  assert.match(by["job:j1"].name, /FCSTL-HH-FIL-VM › Daily/);
  assert.equal(by["job:j2"].status, "warn");
  assert.equal(by["job:j3"], undefined);
  assert.equal(by["agent:ag1"].status, "ok");
  assert.equal(by["alarm:a1"], undefined);
  assert.equal(by["alarm:a2"].status, "crit");
});

test("vcc: stale tenant warn, repo space thresholds, capacity-less repos skipped", () => {
  const r = normalizeVcc({
    now: "2026-12-23T12:00:00Z",
    tenants: [
      { name: "pchcadmin", enabled: true, lastActive: "2026-12-23T11:00:00Z", lastResult: "Success" },
      { name: "axusadmin", enabled: true, lastActive: "2025-09-17T15:24:00Z", lastResult: "Success" },
      { name: "old", enabled: false },
    ],
    repos: [
      { name: "p-fchc-wasabi-us-east-1", type: "WasabiS3", free: 5, total: 100 },
      { name: "Default Backup Repository", type: "WinLocal", free: 30, total: 100 },
      { name: "p-pchc-bkt01", type: "WasabiS3", free: -1, total: -1 },
    ],
    configBackup: { lastResult: "Success" },
  });
  const by = Object.fromEntries(r.items.map((i) => [i.key, i]));
  assert.equal(by["tenant:pchcadmin"].status, "ok");
  assert.equal(by["tenant:pchcadmin"].client, "PCHC");
  assert.equal(by["tenant:axusadmin"].status, "warn");
  assert.equal(by["tenant:old"], undefined);
  assert.equal(by["repo:p-fchc-wasabi-us-east-1"].status, "crit");
  assert.equal(by["repo:p-fchc-wasabi-us-east-1"].client, "FCHC");
  assert.equal(by["repo:default backup repository"].status, "ok");
  assert.equal(by["repo:p-pchc-bkt01"], undefined);
  assert.equal(by["configbackup"].status, "ok");
});

test("collector health: stale after 3 intervals, failing when error is newer", () => {
  const base = { name: "x", label: "X", kind: "pull", expected_sec: 120, last_run: null, item_count: 0, note: null, last_error: null, last_error_at: null };
  const now = Date.parse("2026-12-23T12:00:00Z");
  assert.equal(collectorHealth({ ...base, last_ok: null }, now), "never");
  assert.equal(collectorHealth({ ...base, last_ok: "2026-12-23T11:58:00Z" }, now), "ok");
  assert.equal(collectorHealth({ ...base, last_ok: "2026-12-23T11:40:00Z" }, now), "stale");
  assert.equal(collectorHealth({ ...base, last_ok: "2026-12-23T11:58:00Z", last_error_at: "2026-12-23T11:59:00Z", last_error: "x" }, now), "failing");
});
