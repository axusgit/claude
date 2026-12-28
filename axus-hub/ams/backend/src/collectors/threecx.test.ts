import { test } from "node:test";
import assert from "node:assert/strict";
import { licenseFromLog } from "./threecx.js";

const now = Date.parse("2026-12-24T15:00:00Z");
const L = (ts: string, msg: string) => `${ts}|0047| Info| [MyPhone.License] ${msg}`;

test("3cx license from PBX log: expiry date, extensions, thresholds", () => {
  const axus = licenseFromLog({ fqdn: "axuspbx1.3cx.us", tz: "-0500", lines: [
    L("2026-12-24 09:00:00.023", "Number of extensions: 27, licensed maximum: 40, Chat sent: False"),
    L("2026-12-24 03:56:45.754", "Right now is 40.06:03:14.2453510 before license is expired (40 days)"),
  ] }, now);
  assert.equal(axus.status, "ok"); // 40 days: 3CX warns only at ≤30
  assert.equal(axus.client, "Axus");
  assert.match(axus.summary, /License expires Feb 2, 2027 \(39 days\) · 27 of 40 extensions/);
  const pchg = licenseFromLog({ fqdn: "pchg.3cx.us", lines: [
    L("2026-12-24 03:44:49.088", "Right now is 150.05:15:10.9119922 before license is expired (150 days)"),
    L("2026-12-24 08:59:59.999", "Number of extensions: 430, licensed maximum: 672, Chat sent: False"),
  ] }, now);
  assert.equal(pchg.status, "ok");
  const full = licenseFromLog({ fqdn: "gchi.my3cx.us", lines: [
    L("2026-12-24 03:00:00.000", "Right now is 200.00:00:00.0 before license is expired (200 days)"),
    L("2026-12-24 09:00:00.000", "Number of extensions: 192, licensed maximum: 192, Chat sent: False"),
  ] }, now);
  assert.equal(full.status, "warn");
  assert.match(full.summary, /LIMIT REACHED/);
  assert.equal(licenseFromLog({ fqdn: "x.3cx.us", lines: [L("2026-12-24 03:00:00.000", "Right now is 10.00:00:00.0 before license is expired (10 days)")] }, now).status, "crit");
  assert.equal(licenseFromLog({ fqdn: "x.3cx.us", lines: [] }, now).status, "unknown");
  assert.equal(licenseFromLog({ fqdn: "x.3cx.us", error: "timeout" }, now).status, "unknown");
  assert.equal(licenseFromLog({ fqdn: "ecc-srv-3cx.3cx.us", lines: [] }, now).client, "CHNWF");
});
