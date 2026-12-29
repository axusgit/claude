# Axus Monitoring System (AMS)

One dashboard for the status of everything Axus manages, plus a 6:00 AM ET morning
digest email. `https://ams.axustechnologies.com`, Axus staff only (Authentik group
`app-ams`, or `authentik Admins`). Plan and decisions: `PLAN.md`.

**AMS is read-only toward every source.** Collectors only make GET/list calls.

## Shape

Single image (Node/Fastify backend serving the React/Vite SPA), own Postgres DB `ams`,
compose service `ams` on the hub box. Schema is applied idempotently at startup.

| Collector | Kind | Interval | Source | Credentials |
|-----------|------|----------|--------|-------------|
| `prtg` | pull | 2 min | PRTG `table.json` | `AMS_PRTG_API_TOKEN` (read-only key) |
| `web` | pull | 3 min | HTTPS + TLS expiry of Axus sites | none |
| `aws` | pull | 5 min | Lightsail instances + alarms | `AMS_AWS_*` (lightsail IAM user) |
| `azure` | pull | 5 min | VM power + Resource Health + Service Health | SP `axus-ams-reader` (Reader on 3 subs) |
| `meraki` | push | 5 min | relay on axus-mgmt01 (only IP on the Meraki allowlist) | key stays in `/root/meraki/api_key` |
| `veeam-vspc` | push | 15 min | relay task on axususeast2srv1 (VSPC REST) | CertRenewal module's VSPC key |
| `veeam-vcc` | push | 15 min | relay task on axususeast2srv2 (VBR cmdlets, pwsh 7) | local |

Relays send RAW source data to `POST /api/ingest/<collector>` with a per-relay bearer
token (`AMS_INGEST_TOKENS`); all interpretation is in `backend/src/collectors/push.ts`
(unit-tested: `npm test`). That route skips SSO (geogate still applies).

Rules: stale source (no report in 3 intervals) turns its items grey "No data", never
falsely green. Acknowledge = note + hides from alarm counts until the item recovers
or gets worse. 90 days of status history.

Do not monitor (`mute` table, `src/mutes.ts`): a rule matching item names that contain
a text, either always or outside a daily ET window (optionally weekdays only), e.g. a
clinic bus that is powered off at night. While in effect the items leave the counts,
overall status and digest and are listed under "Not monitored" (Resume deletes the rule).

Open ticket: each issue links to the Service Desk staff console
(`https://service.axustechnologies.com/staff?new=1&title=&desc=&business=&priority=&origin=`),
which opens a prefilled New Ticket form (`openFromLink()` in support `staff.js`). Nothing is
created until the tech clicks Create. AMS→ASD business names: `frontend/src/lib/asd.ts`.
The description is CLIENT-FACING and built by `frontend/src/lib/ticket.ts`: one plain summary
per real problem (PRTG + Meraki views of the same WAN = one line; firewall or all uplinks
down = "site offline" with the affected equipment listed once; Veeam = one line per computer,
first sentence of the reason only), no tool names, no internal links.
Ticket indicator (`backend/src/asd.ts`): AMS reads OPEN Service Desk tickets (not closed,
not archived) every minute with read-only role `ams_ro` on the support DB (column-level
SELECT on tickets/clients/users, `AMS_SUPPORT_DB_URL`, password in vault
`ams-support-db-ro` + hub .env `AMS_SUPPORT_DB_PASSWORD`). A ticket is related to an issue
when it is the same business and its subject/description mentions the issue's device
(PCHG-CHA-FW01), site code (CHA, also inside other device names) or Veeam computer. However
the ticket was opened. Rows show a green "Ticket" badge (reference, status, assignee on
hover; click = `/staff?open=<id>`); the digest lists the ticket number.

Grouping (`frontend/src/lib/group.ts`): issues at the same site fold under one row, keyed
CLIENT-SITE from the device name (2nd dash segment, Axus naming CLIENT-SITE-DEVICE), so
PRTG and Meraki issues of PCHG-CHA meet; Veeam issues group per client + system. A group
row has acknowledge-all, do-not-monitor (prefilled) and one Service Desk ticket for all.

Light/dark toggle in the header (localStorage `ams-theme`).

## Deploy (hub box)

Same as ATRS: copy `axus-hub/ams` (no node_modules/dist) into
`/home/ubuntu/axus-platform/axus-hub/ams`, then
`cd /home/ubuntu/axus-platform/infra && docker compose build ams && docker compose up -d ams`.
Never overwrite the box compose; the `ams` block was inserted before `gotenberg`.

## Relays

- Meraki: `/root/ams/ams_meraki_relay.py` + `/root/ams/token` on axus-mgmt01, root cron `*/5`,
  log `/var/log/ams-meraki-relay.log`.
- Veeam: `C:\ProgramData\Axus\AMS\` on srv1/srv2, task `\Axus\AMS <name> relay` (SYSTEM,
  every 15 min). Installed from `relays/veeam/install-relay.ps1.template` via
  `az vm run-command`. Veeam servers need an explicit yes per change.
  A relay source's public IP must be in the hub geo-firewall allowlist (srv1 172.206.40.229
  added to `/etc/geo-firewall/always-allow.conf` 12/23, Azure GeoIP gap).

Secrets: all in the local vault (`C:\Users\Andy\.axus-secrets`, names `prtg-api-read`,
`aws-lightsail-*`, `azure-ams-reader-*`, `ams-ingest-token-*`) and in the hub `infra/.env`.

## Alert emails (3CX, client Azure backup, FortiGate)

These only report by email to the noc@ distribution group. AMS has its own hidden
shared mailbox ams@axustechnologies.com in that group and reads it every 2 minutes
via Microsoft Graph (`collectors/mail.ts`). The Entra app "Axus AMS Mail Reader" has
no tenant-wide permission: Exchange RBAC for Applications grants "Application
Mail.Read" scoped to the management scope "AMS Ingest mailbox only". Each email is
stored as a `mail_event` (30 days) and items are rebuilt from recent events.
Env: AMS_GRAPH_CLIENT_ID, AMS_GRAPH_CLIENT_SECRET (tenant = AMS_AZURE_TENANT_ID).
Backfill from an export: `docker exec -i <ams> node dist/backfill-mail.js < msgs.json`.

## Day alerts (ntfy push)

`notify.ts` checks every minute and pushes NEW issues to the Axus ntfy server
(env AMS_NTFY_TOPIC, AMS_NTFY_URL default http://ntfy): one push per issue group
(same grouping as the dashboard, `src/group.ts`), critical after 3 min and warnings
after 10 min, never for acknowledged or muted items, "Worse" on warn→crit, "Recovered"
after 5 quiet minutes, and "AMS lost a source" when a collector goes stale.
Silence an issue by acknowledging it or adding a Do-not-monitor rule.

## Out of contract

Equipment not under an Axus support contract is never stored (no item, alert or
digest line): `backend/src/scope.ts`, applied to every collector in
`store.applySnapshot`. Currently: PCHG access points and switches.

## 3CX licenses

Every 3CX edition logs its license check in the management-console log
(`[MyPhone.License] Right now is … before license is expired (N days)` and
`Number of extensions: X, licensed maximum: Y`). A relay on axus-mgmt01
(`/root/ams/ams_3cx_relay.py`, root cron 10:00 + 16:00 ET) reads those lines over SSH
with `/root/ams/3cx_ed25519`, a key each PBX's `authorized_keys` pins to that one
read-only grep (forced command, `restrict`: no shell/PTY/forwarding). No 3CX DB or
config. It pushes to `/api/ingest/3cx`; `collectors/threecx.ts` interprets the lines.

## WAN public IP check (DHCP WANs)

Many client WANs get their public IP by DHCP, so the address can change, usually after an
outage. PRTG pings each WAN by IP; Meraki always knows the current one. Source `wanip`
(`backend/src/wanip.ts`, every 5 min) compares every PRTG device named `<FIREWALL>-WAN<n>`
(Ping sensor) with Meraki's `wan<n>` public IP for that firewall, **for DHCP WANs only**
(Meraki uplink `ipAssignedBy = dhcp`, which includes an MX behind a modem). Static WANs, and so
MX HA pairs on virtual IPs, are skipped: their PRTG host is set on purpose.

| Case | What AMS does |
|---|---|
| Same IP | OK item "Matches Meraki" |
| Different IP, PRTG ping **down 10+ min**, Meraki uplink active/ready on a public IPv4 | **Changes the PRTG device host** to the Meraki IP, reads it back, starts a scan, emails the change (old -> new), lists it in the morning check for 24 h (table `wan_ip_change`) |
| Different IP, ping down < 10 min | waits for the next pass |
| Different IP while the PRTG ping **answers** (static IP block, or the old IP now belongs to someone else), or the new IP is already pinged by another PRTG device | **Warning** item "PRTG pings X but Meraki shows Y"; nothing is changed automatically. Fix PRTG by hand, or mark it Do not monitor if it is intentional |
| Meraki shows the uplink failed / no public IP | OK item, the PRTG ping alert covers it |

Also not checked (no Meraki uplink data): FortiGate sites (ESO) and firewalls Meraki reports no uplinks for (PCHG-DCFHC-FW02);
the source note on the Systems page lists them. PRTG `BCOM-*` devices match Meraki `BCFHC-*`.

When adding a WAN to PRTG, name the device `<CLIENT>-<SITE>-FW01-WAN<n>` exactly like the Meraki
firewall plus `-WAN<n>`, or this check cannot pair it.

PRTG writes use the full-access key (box `.env` `AMS_PRTG_WRITE_TOKEN`, vault `prtg-api-full`).
