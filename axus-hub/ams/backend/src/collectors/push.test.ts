import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMeraki, normalizeVcc, normalizeVspc } from "./push.js";
import { clientFromResource, clientName } from "../clients.js";
import { collectorHealth } from "../store.js";

test("client names normalize across systems", () => {
  assert.equal(clientName("BEACON VET"), "Beacon");
  assert.equal(clientName("BEAER"), "Beacon");
  assert.equal(clientName("Beacon ER"), "Beacon");
  assert.equal(clientFromResource("beaer-3cx-va"), "Beacon");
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
      { name: "hscmdadmin", enabled: true, lastActive: "2026-12-17T12:00:00Z", lastResult: "Success" },   // 6 days
      { name: "gtvddsadmin", enabled: true, lastActive: "2026-12-15T12:00:00Z", lastResult: "Success" },  // 8 days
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
  assert.equal(by["tenant:hscmdadmin"].status, "ok");      // quiet < 7 days is fine
  assert.equal(by["tenant:gtvddsadmin"].status, "warn");
  assert.match(by["tenant:gtvddsadmin"].summary, /no activity in 8 days/);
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

test("meraki license: expiry thresholds and licensed vs in-use counts", async () => {
  const { merakiLicense } = await import("./push.js");
  const now = Date.parse("2026-12-24T12:00:00Z");
  const org = (license: object, devices: object[] = []) => ({ id: "9", name: "BCOM", networks: [], uplinks: [], devices, license }) as never;
  const ok = merakiLicense(org({ status: "OK", expirationDate: "Aug 3, 2028 UTC", licensedDeviceCounts: { wireless: 2, MX68: 1 } },
    [{ serial: "1", model: "MR36", networkId: "N", status: "online" }, { serial: "2", model: "MX68", networkId: "N", status: "online" }]), now)!;
  assert.equal(ok.status, "ok");
  assert.match(ok.summary, /expires Aug 3, 2028 · licensed: 2 wireless, 1 MX/);
  const short = merakiLicense(org({ status: "OK", expirationDate: "Aug 3, 2028 UTC", licensedDeviceCounts: { wireless: 1 } },
    [{ serial: "1", model: "MR36", networkId: "N", status: "online" }, { serial: "2", model: "CW9164", networkId: "N", status: "online" }, { serial: "3", model: "MR36" }]), now)!;
  assert.equal(short.status, "ok"); // Meraki says OK → counts are informational only
  const short2 = merakiLicense(org({ status: "License Required", expirationDate: "Aug 3, 2028 UTC", licensedDeviceCounts: { wireless: 1 } },
    [{ serial: "1", model: "MR36", networkId: "N", status: "online" }, { serial: "2", model: "CW9164", networkId: "N", status: "online" }]), now)!;
  assert.equal(short2.status, "warn");
  assert.match(short2.summary, /wireless 2 in use \/ 1 licensed/);
  const { licenseKey } = await import("./push.js");
  assert.equal(licenseKey("MX68CW-NA", "appliance", { MX68CW: 1, MX68: 1 }), "MX68CW");
  assert.equal(licenseKey("MS130-24P", "switch", { "MS130-24": 1 }), "MS130-24");
  assert.equal(licenseKey("MG41E", "cellularGateway", { MG41: 1 }), "MG41");
  assert.equal(licenseKey("MS120-48LP", "switch", { "MS120-48LP": 1, "MS120-48FP": 1 }), "MS120-48LP");
  assert.equal(merakiLicense(org({ status: "OK", expirationDate: "Feb 10, 2027 UTC", licensedDeviceCounts: {} }), now)!.status, "warn");
  assert.equal(merakiLicense(org({ status: "OK", expirationDate: "Jan 10, 2027 UTC", licensedDeviceCounts: {} }), now)!.status, "crit");
  const exp = merakiLicense(org({ status: "License Expired", expirationDate: "Oct 6, 2024 UTC", licensedDeviceCounts: {} }), now)!;
  assert.equal(exp.status, "crit");
  assert.match(exp.summary, /EXPIRED Oct 6, 2024/);
});
