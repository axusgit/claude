import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, type Open } from "./notify.js";

const T0 = Date.parse("2026-12-23T18:00:00Z");
const min = (m: number) => T0 + m * 60_000;
const at = (m: number) => new Date(min(m)).toISOString();
const it = (id: string, name: string, status: string, sinceMin: number, extra: object = {}) => ({
  id, name, client: "PCHG", system: "PRTG", status, summary: `${name} is ${status}`, status_since: at(sinceMin), ack: null, mute: null, ...extra,
}) as never;

test("one push per site group, after the hold time", () => {
  const items = [it("a", "PCHG-CHA-FW01 › Ping", "crit", 0), it("b", "PCHG-CHA-SW01 › Ping", "crit", 0), it("c", "PCHG-ROW-FW01-WAN2 › Ping", "warn", 0)];
  assert.equal(plan(items, [], min(2)).pushes.length, 0); // crit held 3 min
  const p = plan(items, [], min(4));
  assert.deepEqual(p.pushes.map((x) => x.title), ["DOWN: PCHG-CHA (2 issues)"]); // warn held 10 min
  assert.equal(plan(items, [], min(11)).pushes.length, 2);
});

test("acked/muted never alert; known groups don't repeat; escalation does", () => {
  const open: Open[] = [{ key: "PCHG-CHA", label: "PCHG-CHA", status: "warn", sent_at: at(0), clear_since: null }];
  assert.equal(plan([it("a", "PCHG-CHA-FW01", "warn", 0)], open, min(30)).pushes.length, 0);
  assert.equal(plan([it("a", "PCHG-CHA-FW01", "crit", 0)], open, min(30)).pushes[0].title, "Worse: PCHG-CHA");
  assert.equal(plan([it("x", "OBFH-MMC3-FW01", "crit", 0, { ack: { note: "" } })], [], min(30)).pushes.length, 0);
  assert.equal(plan([it("x", "OBFH-MMC3-FW01", "crit", 0, { mute: { active: true } })], [], min(30)).pushes.length, 0);
});

test("recovered only after 5 quiet minutes, silently dropped when acked", () => {
  const open: Open[] = [{ key: "PCHG-CHA", label: "PCHG-CHA", status: "crit", sent_at: at(0), clear_since: null }];
  const ok = [it("a", "PCHG-CHA-FW01", "ok", 20)];
  const p1 = plan(ok, open, min(21));
  assert.equal(p1.pushes.length, 0);
  assert.ok(p1.upsert[0].clear_since);
  const p2 = plan(ok, [{ ...open[0], clear_since: at(21) }], min(27));
  assert.deepEqual(p2.pushes.map((x) => x.title), ["Recovered: PCHG-CHA"]);
  const acked = [it("a", "PCHG-CHA-FW01", "crit", 0, { ack: { note: "" } })];
  assert.equal(plan(acked, [{ ...open[0], clear_since: at(21) }], min(27)).pushes.length, 0);
  // stale source (unknown) is not a recovery
  assert.equal(plan([it("a", "PCHG-CHA-FW01", "unknown", 0)], open, min(30)).upsert.length, 0);
});

test("a flood of new groups becomes one summary push", () => {
  const items = Array.from({ length: 9 }, (_, n) => it(`i${n}`, `PCHG-S${n}-FW01`, "crit", 0));
  const p = plan(items, [], min(5));
  assert.equal(p.pushes.length, 1);
  assert.equal(p.pushes[0].title, "9 new issues");
  assert.equal(p.upsert.length, 9);
});
