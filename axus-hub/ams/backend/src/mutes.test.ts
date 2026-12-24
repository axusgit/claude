import { test } from "node:test";
import assert from "node:assert/strict";
import { matchMute, muteInEffect } from "./mutes.js";

test("mute rules: name match and ET time window", () => {
  const rules = [{ pattern: "obfh-mmc3" }];
  assert.ok(matchMute("OBFH-MMC3-FW01 WAN1", rules));
  assert.equal(matchMute("OBFH-EVANS-FW01", rules), undefined);

  const always = { mode: "always" as const, start_hm: null, end_hm: null, weekdays_only: false };
  assert.equal(muteInEffect(always), true);

  const day = { mode: "hours" as const, start_hm: "07:00", end_hm: "19:00", weekdays_only: true };
  // Wed Dec 23 2026: 15:00 UTC = 10:00 ET (monitored), 03:00 UTC = 22:00 ET Tue (ignored)
  assert.equal(muteInEffect(day, new Date("2026-12-23T15:00:00Z")), false);
  assert.equal(muteInEffect(day, new Date("2026-12-23T03:00:00Z")), true);
  // Sat Dec 26 2026 10:00 ET: weekdays only, so ignored
  assert.equal(muteInEffect(day, new Date("2026-12-26T15:00:00Z")), true);
  // Window crossing midnight: monitored 22:00 to 06:00
  const night = { mode: "hours" as const, start_hm: "22:00", end_hm: "06:00", weekdays_only: false };
  assert.equal(muteInEffect(night, new Date("2026-12-24T04:00:00Z")), false);   // 23:00 ET
  assert.equal(muteInEffect(night, new Date("2026-12-23T17:00:00Z")), true);    // 12:00 ET
});
