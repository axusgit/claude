import { test } from "node:test";
import assert from "node:assert/strict";
import { buildItems, parseMail, type MailEvent, type MailMsg } from "./mail.js";

const NOW = Date.parse("2026-12-23T22:00:00Z");
let n = 0;
const msg = (subject: string, received: string, o: Partial<MailMsg> = {}): MailMsg =>
  ({ id: `m${n++}`, received, from: "noreply@3cx.net", fromName: "", subject, body: "", ...o });
const ev = (m: MailMsg) => parseMail(m) as MailEvent;

test("3cx: subjects map to PBX + client, routine notices ignored", () => {
  const b = ev(msg("3CX Notification: Backup Complete - ecc-srv-3cx.3cx.us", "2026-12-23T06:05:40Z", { fromName: "3CX Communications System - CHNWF" }));
  assert.equal(b.kind, "backup-ok");
  assert.equal(b.key, "ecc-srv-3cx.3cx.us");
  assert.equal(b.client, "CHNWF");
  assert.equal(ev(msg("3CX Notification: Backup Complete - axuspbx1.3cx.us", "x", { fromName: "3CX Communications System - AT" })).client, "Axus");
  assert.equal(ev(msg("FW: 3CX Notification: Backup Complete - gchi.my3cx.us", "x", { fromName: "Axus Info" })).client, "GCHI");
  assert.equal(ev(msg("3CX Notification: Backup Complete - 3cxgtvdds.3cx.us", "x", { from: "service@axustechnologies.com" })).client, "GTVDDS");
  assert.equal(ev(msg("3CX Notification: Your 3CX License Limit is Reached - gchi.my3cx.us", "x")).kind, "license");
  assert.equal(parseMail(msg("3CX Notification: A New Update is Available - pchg.3cx.us", "x")), null);
  assert.equal(parseMail(msg("3CX Alert: Trunk L:10002(SIPTRUNK-1) has been changed - System wide", "x")), null);
  assert.equal(parseMail(msg("New Voicemail from +18133500505 - COMM-FUSION INC", "x")), null);
  const e = ev(msg("3CX Notification: Emergency Number Dialed - E911 - LAC - ROW", "x", { fromName: "3CX Communications System - PCHG" }));
  assert.equal(e.kind, "e911");
  assert.equal(e.client, "PCHG");
  assert.equal(parseMail(msg("3CX Notification: Emergency Number Dialed - E933 - JAX - DEFAULT", "x")), null);
  assert.equal(ev(msg("3CX Alert: Trunk Failover or max amount of calls available for the trunk has been reached - System wide", "x", { fromName: "3CX Communications System - GCHI" })).kind, "trunk");
});

test("3cx: backup ok, no backup for 7 days warns, license limit warns for 26 h", () => {
  const evs = [
    ev(msg("3CX Notification: Backup Complete - pchg.3cx.us", "2026-12-23T05:02:22Z")),
    ev(msg("3CX Notification: Backup Complete - pchg.3cx.us", "2026-12-22T05:02:22Z")),
    ev(msg("3CX Notification: Backup Complete - empoweru.fl.3cx.us", "2026-12-21T05:01:36Z", { fromName: "3CX Communications System - Empower-U" })),
    ev(msg("3CX Notification: Your 3CX License Limit is Reached - gchi.my3cx.us", "2026-12-23T12:00:00Z")),
  ];
  const items = buildItems(evs, NOW);
  const get = (name: string) => items.find((i) => i.name === name)!;
  assert.equal(get("pchg.3cx.us backup").status, "ok");
  assert.equal(get("empoweru.fl.3cx.us backup").status, "ok");          // 2 days without: fine
  assert.equal(get("empoweru.fl.3cx.us backup").client, "Empower U");
  const later = (days: number) => buildItems(evs, NOW + days * 24 * 3600_000).find((i) => i.name === "empoweru.fl.3cx.us backup")!.status;
  assert.equal(later(4), "ok");      // 6 days without a backup
  assert.equal(later(6), "warn");    // 8 days
  assert.equal(get("gchi.my3cx.us license").status, "warn");
  // Weekly PBX: two backups 7 days apart → not stale 3 days after the last one.
  const wk = buildItems([
    ev(msg("3CX Notification: Backup Complete - tele-dent.fl.3cx.us", "2026-12-20T05:01:23Z")),
    ev(msg("3CX Notification: Backup Complete - tele-dent.fl.3cx.us", "2026-12-13T05:01:20Z")),
  ], NOW)[0];
  assert.equal(wk.status, "ok");
  assert.equal(wk.client, "Teledent");
  assert.equal(buildItems(evs, NOW + 2 * 24 * 3600_000).find((i) => i.name === "gchi.my3cx.us license")!.status, "ok");
});

const AZ_BODY = `Azure Monitor alert 'chcp-backup-alert' was activated for 'CHCP-VLT-01' at December 23, 2026 16:30 UTC
 Operation name Microsoft.RecoveryServices/vaults/backupFabrics/protectionContainers/protectedItems/backup/action
 Level Informational
 Properties {"Entity Name":"proxychcp01","Job Id":"2401af86","Start Time":"2026-12-23 16:21:31Z"}
 Subscription name: chcp`;

test("azure backup: job-started notices track the last backup per server", () => {
  const e = ev(msg("Important notice: Azure Monitor alert chcp-backup-alert was activated", "2026-12-23T16:43:49Z", { from: "azure-noreply@microsoft.com", body: AZ_BODY }));
  assert.equal(e.source, "azure-backup");
  assert.equal(e.client, "Evara Health");
  assert.equal(e.key, "CHCP-VLT-01/proxychcp01");
  assert.equal(buildItems([e], NOW)[0].status, "ok");
  assert.equal(buildItems([e], NOW + 30 * 3600_000)[0].status, "warn");
  const err = ev(msg("Important notice: Azure Monitor alert jtchs-backup-alert was activated", "2026-12-23T16:00:00Z",
    { body: AZ_BODY.replace("Informational", "Error").replace("chcp", "jtchs").replace("CHCP-VLT-01", "JTCHS-VLT-02") }));
  assert.equal(err.source, "azure-alert");
  assert.equal(buildItems([err], NOW)[0].status, "crit");
  assert.equal(parseMail(msg("Fired:Sev3 Azure Monitor Alert VM Availability - pchgdns1 on pchgdns1", "x")), null);
});

test("fortigate: failed/locked logins warn for 24 h, successful logins are context", () => {
  const bad = ev(msg("ESO FortiGate: Admin login disabled", "2026-12-23T20:59:12Z", { from: "DoNotReply@notification.fortinet.net",
    body: "ESO FortiGate alert\r\nEvent:      Admin login disabled\r\nMessage:    Login disabled from IP 172.20.1.3 for 60 seconds because of 3 bad attempts\r\nLevel:      alert\r\nDevice:     FortiGate-81F-Trinity (FGT81FTK24006156)\r\n" }));
  const good = ev(msg("ESO FortiGate: Admin login successful", "2026-12-18T21:58:02Z", {
    body: "Event:      Admin login successful\r\nMessage:    Administrator admin logged in successfully from https(47.198.216.93)\r\nLevel:      information\r\n" }));
  assert.equal(bad.kind, "login-failed");
  assert.equal(good.kind, "login");
  const it = buildItems([bad, good], NOW)[0];
  assert.equal(it.status, "warn");
  assert.equal(it.client, "ESO");
  assert.match(it.summary, /3 bad attempts/);
  const later = buildItems([bad, good], NOW + 2 * 24 * 3600_000)[0];
  assert.equal(later.status, "ok");
});
