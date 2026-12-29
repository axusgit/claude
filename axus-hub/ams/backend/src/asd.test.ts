import { test } from "node:test";
import assert from "node:assert/strict";
import { itemKeywords, relatedTickets, type AsdTicket } from "./asd.js";

const t = (id: number, business: string, title: string, description = ""): AsdTicket =>
  ({ id, reference: `T-${id}`, title, description, status: "open", business, assignee: null, created_at: "" });

test("keywords from item names", () => {
  assert.deepEqual(itemKeywords("PCHG-CHA-NET01 › PCHG-CHA-FW01 WAN", "Meraki"),
    { device: ["PCHG-CHA-NET01", "PCHG-CHA-FW01"], site: ["CHA"] });
  assert.deepEqual(itemKeywords("PCHG-CHA-FW01-WAN2 › Ping", "PRTG"),
    { device: ["PCHG-CHA-FW01-WAN2", "PCHG-CHA-FW01"], site: ["CHA"] });
  assert.deepEqual(itemKeywords("OBFH-MMC3 › OBFH-MMC3-FW01", "Meraki"),
    { device: ["OBFH-MMC3", "OBFH-MMC3-FW01"], site: ["MMC3"] });
  assert.ok(itemKeywords("Backup agent job state: P-ARMS-WIN-WK-9PM_HOST-ARMS-01", "Veeam VSPC").device.includes("HOST-ARMS-01"));
  assert.ok(itemKeywords("VM-ARMS-DENTRIX › P-ARMS-WIN-SRV_VM-ARMS-DENTRIX", "Veeam VSPC").device.includes("VM-ARMS-DENTRIX"));
});

test("related open tickets: same business + mentions site/device", () => {
  const tickets = [
    t(1, "Premier HealthCare Group (PCHG)", "CHA site offline"),
    t(2, "Premier HealthCare Group (PCHG)", "Printer jam", "Front desk printer at HHS"),
    t(3, "Orange Blossom Family Health", "CHA question"),                       // other business
    t(4, "Premier HealthCare Group (PCHG)", "Replace PCHG-CHA-AP02"),          // site inside device name
    t(5, "Premier HealthCare Group (PCHG)", "Chart access", "chat with CHAD"), // no whole-word CHA
    t(6, "Alabama Regional Medical Services", "Dentrix server backup", "VM-ARMS-DENTRIX warnings"),
  ];
  const ids = (name: string, client: string, system = "Meraki") =>
    relatedTickets({ name, client, system }, tickets).map((x) => x.id);
  assert.deepEqual(ids("PCHG-CHA-NET01 › PCHG-CHA-FW01", "PCHG"), [1, 4]);
  assert.deepEqual(ids("PCHG-CHA-FW01-WAN2 › Ping", "PCHG", "PRTG"), [1, 4]);
  assert.deepEqual(ids("PCHG-HERBUS-NET01 › PCHG-HERBUS-FW01", "PCHG"), []);
  assert.deepEqual(ids("VM-ARMS-DENTRIX › P-ARMS-WIN-SRV_VM-ARMS-DENTRIX", "ARMS", "Veeam VSPC"), [6]);
});

test("two-letter site codes (PCHG-CC) match only in capitals", () => {
  assert.deepEqual(itemKeywords("PCHG-CC-NET01 › PCHG-CC-FW01 WAN", "Meraki"),
    { device: ["PCHG-CC-NET01", "PCHG-CC-FW01"], site: ["CC"] });
  const tickets = [
    t(1, "Premier HealthCare Group (PCHG)", "CC site offline", "The CC site has been offline"),
    t(2, "Premier HealthCare Group (PCHG)", "Fax issue", "cc: Travis, Cc the front desk"),   // not the site
    t(3, "Orange Blossom Family Health", "CC site offline"),                                  // other business
  ];
  const ids = (name: string, system = "Meraki") =>
    relatedTickets({ name, client: "PCHG", system }, tickets).map((x) => x.id);
  assert.deepEqual(ids("PCHG-CC-NET01 › PCHG-CC-FW01"), [1]);
  assert.deepEqual(ids("PCHG-CC-NET01 › PCHG-CC-FW01 WAN"), [1]);
  assert.deepEqual(ids("PCHG-CC-FW01-WAN2 › Ping", "PRTG"), [1]);
});
