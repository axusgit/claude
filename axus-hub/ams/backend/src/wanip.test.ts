import { test } from "node:test";
import assert from "node:assert/strict";
import { assess, findChanges, publicIpv4, type Row } from "./wanip.js";

const now = Date.parse("2026-12-28T19:00:00Z");
const ago = (min: number) => new Date(now - min * 60_000).toISOString();
const prtg = (id: number, device: string, host: string, status = "crit", downMin = 60, type = "Ping"): Row =>
  ({ id: `prtg:${id}`, client: "PCHG", name: `${device} › Ping`, status, status_since: ago(downMin), last_seen: ago(1),
    detail: { host, type, device_id: id + 1000 } });
const wan = (fw: string, uplinks: Array<{ interface: string; status: string; publicIp?: string; ipAssignedBy?: string }>, seenMin = 2): Row =>
  ({ id: `meraki:wan:${fw}`, client: "PCHG", name: `${fw.replace("-FW01", "-NET01")} › ${fw} WAN`, status: "ok",
    status_since: ago(60), last_seen: ago(seenMin), detail: { uplinks: uplinks.map((u) => ({ ipAssignedBy: "dhcp", ...u })) } });

test("public IPv4 check", () => {
  assert.ok(publicIpv4("108.191.159.58"));
  for (const x of ["10.0.0.1", "192.168.1.1", "172.20.1.1", "100.64.0.1", "0.0.0.0", "1.2.3", "300.1.1.1", null]) assert.ok(!publicIpv4(x), String(x));
});

test("CHA case: WAN2 down in PRTG, Meraki wan2 active on a new IP -> change", () => {
  const c = findChanges([
    prtg(2930, "PCHG-CHA-FW01-WAN2", "108.188.253.141"),
    wan("PCHG-CHA-FW01", [{ interface: "wan2", status: "active", publicIp: "108.191.159.58" }]),
  ], now);
  assert.equal(c.length, 1);
  assert.deepEqual({ ...c[0] }, { client: "PCHG", prtgName: "PCHG-CHA-FW01-WAN2", sensorId: 2930, deviceId: 3930, iface: "WAN2",
    firewall: "PCHG-CHA-FW01", oldIp: "108.188.253.141", newIp: "108.191.159.58", uplinkStatus: "active", prtgStatus: "crit" });
});

test("no change when it shouldn't", () => {
  const base = (r: Row[]) => findChanges(r, now).length;
  // CC case: site really down, Meraki uplink failed (same IP)
  assert.equal(base([prtg(1, "PCHG-CC-FW01-WAN2", "67.79.162.106"), wan("PCHG-CC-FW01", [{ interface: "wan2", status: "failed", publicIp: "67.79.162.106" }])]), 0);
  // same IP
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "1.1.1.1" }])]), 0);
  // down only 5 min
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1", "crit", 5), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }])]), 0);
  // sensor up
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1", "ok"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }])]), 0);
  // other interface only
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1"), wan("X-FW01", [{ interface: "wan2", status: "active", publicIp: "2.2.2.2" }])]), 0);
  // stale Meraki data
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }], 60)]), 0);
  // private IP from Meraki (behind a modem in router mode)
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "192.168.1.10" }])]), 0);
  // new IP already pinged by another PRTG device
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1"), prtg(2, "X-FW01-WAN2", "2.2.2.2", "ok"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }])]), 0);
  // not a Ping sensor, or not a WAN device name
  assert.equal(base([prtg(1, "X-FW01-WAN1", "1.1.1.1", "crit", 60, "HTTP"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }])]), 0);
  assert.equal(base([prtg(1, "X-FW01", "1.1.1.1"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }])]), 0);
});

test("every WAN gets a verdict: match / mismatch / wait / no-ip / unchecked", () => {
  const a = (r: Row[]) => assess(r, now).checks.map((c) => c.action);
  assert.deepEqual(a([prtg(1, "X-FW01-WAN1", "1.1.1.1", "ok"), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "1.1.1.1" }])]), ["match"]);
  // ROW case: PRTG WAN1 pings the WAN2 address and answers -> warning, never auto-changed
  assert.deepEqual(a([prtg(1, "PCHG-ROW-FW01-WAN1", "172.109.127.66", "ok"), wan("PCHG-ROW-FW01", [{ interface: "wan1", status: "ready", publicIp: "24.129.164.74" }, { interface: "wan2", status: "active", publicIp: "172.109.127.66" }])]), ["mismatch"]);
  // different IP, no HA, ping answers -> warning only
  assert.deepEqual(a([prtg(1, "X-FW01-WAN1", "12.110.167.29", "ok"), wan("X-FW01", [{ interface: "wan1", status: "ready", publicIp: "12.110.167.27" }])]), ["mismatch"]);
  assert.deepEqual(a([prtg(1, "X-FW01-WAN1", "1.1.1.1", "crit", 5), wan("X-FW01", [{ interface: "wan1", status: "active", publicIp: "2.2.2.2" }])]), ["wait"]);
  assert.deepEqual(a([prtg(1, "X-FW01-WAN1", "1.1.1.1"), wan("X-FW01", [{ interface: "wan1", status: "failed", publicIp: "1.1.1.1" }])]), ["no-ip"]);
  assert.deepEqual(assess([prtg(1, "ESO-TRINITY-FW01-WAN2", "1.1.1.1")], now).unchecked, ["ESO-TRINITY-FW01-WAN2"]);
});

test("BCOM devices in PRTG match BCFHC firewalls in Meraki", () => {
  const c = assess([prtg(1, "BCOM-CBW-FW01-WAN2", "1.1.1.1"), wan("BCFHC-CBW-FW01", [{ interface: "wan2", status: "active", publicIp: "2.2.2.2" }])], now).checks;
  assert.equal(c.length, 1);
  assert.equal(c[0].action, "fix");
});

test("only DHCP WANs are checked; static ones are skipped", () => {
  const r = assess([
    prtg(1, "PCHG-CC-FW01-WAN2", "67.79.162.106"),
    wan("PCHG-CC-FW01", [{ interface: "wan2", status: "active", publicIp: "9.9.9.9", ipAssignedBy: "static" }]),
    prtg(2, "CHC-CLI-SDWAN01-WAN1", "12.110.167.29", "ok"),       // HA virtual IP, static
    wan("CHC-CLI-SDWAN01", [{ interface: "wan1", status: "ready", publicIp: "12.110.167.27", ipAssignedBy: "static" }]),
  ], now);
  assert.equal(r.checks.length, 0);
  assert.deepEqual(r.static, ["PCHG-CC-FW01-WAN2", "CHC-CLI-SDWAN01-WAN1"]);
  // MX behind a modem gets a private DHCP address; the public IP can change too -> still checked
  assert.equal(findChanges([prtg(3, "PCHG-SUM-FW01-WAN1", "24.129.184.29"),
    wan("PCHG-SUM-FW01", [{ interface: "wan1", status: "active", publicIp: "24.129.184.99", ipAssignedBy: "dhcp" }])], now).length, 1);
});
