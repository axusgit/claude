import { test } from "node:test";
import assert from "node:assert/strict";
import { inScope } from "./scope.js";

test("PCHG APs and switches are out of scope, everything else stays", () => {
  assert.equal(inScope({ client: "PCHG", name: "PCHG-CHA-NET01 › PCHG-CHA-SW01", detail: { productType: "switch" } }), false);
  assert.equal(inScope({ client: "PCHG", name: "PCHG-HUD-HS-NET01 › PCHG-HHS-AP03", detail: { productType: "wireless" } }), false);
  assert.equal(inScope({ client: "PCHG", name: "PCHG-CHA-SW01 › Ping", detail: null }), false); // PRTG, by name
  assert.equal(inScope({ client: "PCHG", name: "PCHG-CHA-NET01 › PCHG-CHA-FW01", detail: { productType: "appliance" } }), true);
  assert.equal(inScope({ client: "PCHG", name: "PCHG-CHA-NET01 › PCHG-CHA-FW01 WAN", detail: { serial: "x" } }), true);
  assert.equal(inScope({ client: "PCHG", name: "PCHG-CHA-FW01-WAN2 › Ping", detail: null }), true);
  assert.equal(inScope({ client: "PCHG", name: "Premier Community HealthCare license", detail: {} }), true);
  assert.equal(inScope({ client: "BCOM", name: "BCFHC-CBW-NET01 › BCFHC-CBW-AP01", detail: { productType: "wireless" } }), true);
});
