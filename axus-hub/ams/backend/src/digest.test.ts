import { test } from "node:test";
import assert from "node:assert/strict";
import { digestGroups, recoveredHtml, ticketClusters } from "./digest.js";
import type { ItemState } from "./store.js";

const it = (id: string, client: string, system: string, name: string, status: string, tickets: ItemState["tickets"] = []) =>
  ({ id, client, system, name, status, summary: "x", status_since: "2026-12-24T10:00:00Z", tickets, ack: null, mute: null }) as unknown as ItemState;
const tk = { asd_id: 7, reference: "T-1", title: "CHA down", status: "in_progress", assignee: "Joe", created_at: "2026-12-24T11:00:00Z" };

test("digest: one header per site, ticket on the group, untouched groups first", () => {
  const g = digestGroups([
    it("1", "PCHG", "PRTG", "PCHG-CHA-FW01-WAN2 › Ping", "crit", [tk]),
    it("2", "PCHG", "Meraki", "PCHG-CHA-NET01 › PCHG-CHA-FW01", "crit", [tk]),
    it("3", "BCOM", "PRTG", "BCOM-CBW-FW01-WAN2 › Ping", "crit"),
    it("4", "BCOM", "Meraki", "BCFHC-CBW-NET01 › BCFHC-CBW-FW01 WAN", "warn"),
    it("5", "HSCMD", "3CX", "hscmd.my3cx.us license", "warn"),
  ]);
  assert.deepEqual(g.map((x) => x.label), ["BCOM-CBW", "PCHG-CHA", "HSCMD · 3CX"]);
  assert.equal(g[0].status, "crit");
  assert.equal(g[0].items.length, 2);
  assert.deepEqual(g[1].tickets.map((t) => t.reference), ["T-1"]);
  assert.equal(g[1].untracked, 0);
});

test("digest: a ticket for one host doesn't cover the client's other alerts", () => {
  const t = { ...tk, reference: "T-5666584", title: "Backup warnings: HOST-ARMS-01" };
  const [g] = digestGroups([
    it("a", "ARMS", "Veeam VSPC", "HOST-ARMS-01 › P-ARMS-WK_HOST-ARMS-01", "warn", [t]),
    it("b", "ARMS", "Veeam VSPC", "VM-ARMS-DENTRIX › B-ARMS-SUN_VM-ARMS-DENTRIX", "warn"),
  ]);
  assert.equal(g.label, "ARMS · Veeam VSPC");
  assert.equal(g.untracked, 1);
  assert.deepEqual(g.items.map((i) => i.tickets.length), [1, 0]);
});

test("digest: a Veeam alarm for a job merges into the job line", () => {
  const t = { ...tk, reference: "T-9" };
  const [g] = digestGroups([
    it("j", "ARMS", "Veeam VSPC", "HOST-ARMS-02 › P-ARMS-WK_HOST-ARMS-02", "warn"),
    it("a", "ARMS", "Veeam VSPC", "Backup agent job state: P-ARMS-WK_HOST-ARMS-02", "warn", [t]),
    it("b", "ARMS", "Veeam VSPC", "VM-ARMS-DENTRIX › B-ARMS-SUN_VM-ARMS-DENTRIX", "warn"),
  ]);
  assert.equal(g.items.length, 2);
  assert.deepEqual(g.items[0].tickets.map((x) => x.reference), ["T-9"]);
});

test("digest: same machine, same cause on two jobs is one line", () => {
  const a = it("1", "ARMS", "Veeam VSPC", "VM-ARMS-DENTRIX › P-ARMS-8PM_VM-ARMS-DENTRIX", "warn");
  const b = it("2", "ARMS", "Veeam VSPC", "VM-ARMS-DENTRIX › B-ARMS-SUN_VM-ARMS-DENTRIX", "warn");
  a.summary = "Warning, last ended Dec 25, 11:16 PM ET · Unable to truncate SQL logs";
  b.summary = "Warning, last ended Dec 20, 8:23 PM ET · Unable to truncate SQL logs";
  const c = it("3", "ARMS", "Veeam VSPC", "HOST-ARMS-01 › P-ARMS-9PM_HOST-ARMS-01", "warn");
  c.summary = "Warning, last ended Dec 25, 11:11 PM ET · Unable to truncate SQL logs";
  const [g] = digestGroups([a, b, c]);
  assert.equal(g.items.length, 2);   // other host stays separate
  assert.equal(g.items[0].name, "VM-ARMS-DENTRIX › P-ARMS-8PM_VM-ARMS-DENTRIX, B-ARMS-SUN_VM-ARMS-DENTRIX");
});

test("digest: alerts under the same ticket cluster together, others stay single", () => {
  const t2 = { ...tk, asd_id: 8, reference: "T-2" };
  const c = ticketClusters([
    it("1", "PCHG", "PRTG", "A", "crit", [tk]),
    it("2", "PCHG", "Meraki", "B", "crit"),
    it("3", "PCHG", "Meraki", "C", "crit", [tk]),
    it("4", "PCHG", "Meraki", "D", "crit", [t2]),
    it("5", "PCHG", "Meraki", "E", "crit"),
  ]);
  assert.deepEqual(c.map((x) => x.items.map((i) => i.name).join("")), ["AC", "B", "D", "E"]);
});

test("back to normal: one box per open ticket, recovery time shown", () => {
  const rec = (id: string, name: string) =>
    ({ ...it(id, "PCHG", "Meraki", name, "ok", [tk]), recovered: { at: "2026-12-28T18:30:00Z", from: "crit" } }) as ItemState;
  const h = recoveredHtml([rec("a", "PCHG-CHA-NET01 › PCHG-CHA-FW01"), rec("b", "PCHG-CHA-NET01 › PCHG-CHA-FW01 WAN")]);
  assert.equal((h.match(/>T-1</g) ?? []).length, 1);          // ticket shown once
  assert.match(h, /PCHG-CHA-FW01 WAN/);
  assert.match(h, /Back to normal since Dec 28, 1:30 PM \(was Critical\)/);
});
