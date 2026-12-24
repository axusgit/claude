# Axus Monitoring System (AMS) — Kickoff Plan

Started 2026-12-23. Owner: Andy.

## Goal

One screen that shows the health of everything Axus manages, so the morning check is
"open AMS" instead of reading alert emails and logging in to PRTG, VSPC, 3CX, Azure,
AWS, Meraki and the rest. Green means nothing needs attention. Anything not green says
what is wrong, for which client, since when, and links straight to the source system.

## Principles

- **Read-only.** AMS never changes anything in a source system. API keys are read-only
  wherever the vendor allows it.
- **Normalized status.** Every source is turned into the same record:
  `source · client · object · status (ok/warn/crit/unknown) · summary · since · link`.
- **Stale = unknown.** If a collector has not reported in its expected window, its tiles
  turn grey ("no data since 06:10"), never stay falsely green.
- **Secrets stay where they live.** Keys in `.env` / root-only files on the box that
  needs them; never in git, memory or output.
- **Client-first view.** Top level is by client (Axus, PCHG, PCHC, BCOM, Beacon, OBFH,
  CHNWF, Camillus, RBW, ESO, GCHI...), with a "by system" toggle.

## Architecture (recommended)

```
 sources ─► collectors ─► ingest API ─► Postgres (status + history) ─► dashboard SPA
                                                          └─► morning digest email (7:00 ET)
```

- **Hub product** at `ams.axustechnologies.com`, same shape as ATRS/eSign:
  Node/Fastify backend serving a React/Vite SPA, own DB `ams`, Authentik SSO
  (`app-ams`, `ams-role-admin`), geogate. Dir `axus-hub/ams/`.
- **Collectors** run as scheduled jobs inside the AMS container for sources reachable
  from the hub box. Sources that are IP-locked elsewhere get a tiny **relay** that
  pushes to `POST /api/ingest` with a per-collector token:
  - Meraki: relay on **axus-mgmt01** (only IP on the Meraki API allowlist; key stays
    in `/root/meraki/api_key`).
  - Veeam VSPC/VCC: relay (scheduled task) on **axususeast2srv1/srv2** or read the
    VSPC REST API if the hub can reach :1280.
- **Email ingestion**: Graph poller (same approach as the ASD service@ auto-responder)
  reads alert emails from a mailbox (noc@ / info@), parses known senders into status
  records, and files them. Covers systems with no usable API.

Note: hub box has 1.9 GB RAM. AMS is light (polling + Postgres rows), but if it grows,
resize the box or give AMS its own small VM like ACAS.

## Source inventory (first pass, from what Axus runs today)

| # | Source | What to show | How | Phase |
|---|--------|-------------|-----|-------|
| 1 | **PRTG** (20.115.69.159) | Down/warning sensors by client (WAN circuits, devices) | API `table.json` + `getstatus` | 1 |
| 2 | **Veeam VSPC** (vspc.axusbackups.com) | Agent job results last 24h, failed/warning jobs, agents offline | VSPC REST API | 1 |
| 3 | **Veeam VCC** (vcc.axusbackups.com) | Tenant backup/backup copy results, repo space | VBR PowerShell relay or job emails | 1 |
| 4 | **Meraki** (7 orgs) | Offline devices, WAN uplink status, firmware events | Dashboard API via mgmt01 relay | 1 |
| 5 | **AWS Lightsail** | Instance state, CloudWatch alarms in ALARM | AWS API (read-only IAM) | 1 |
| 6 | **Azure** | VM power state, Resource Health, Service Health, patch results | Azure API (Reader SP) | 1 |
| 7 | **3CX fleet** (10 PBXs) | PBX reachable, trunks registered, version, license/expiry, disk | 3CX V20 XAPI / HTTPS probe | 2 |
| 8 | **Axus products** | ASD, Hub/Authentik, ATRS, APMS, eSign, File Share, SRA, ACAS, website | HTTPS health checks + existing ntfy watchers | 1 |
| 9 | **Alert emails** | Anything only reported by email (Veeam, PRTG notifications, 3CX, vendors) | Graph mailbox poller + parsers | 2 |
| 10 | **Certificates & domains** | TLS expiry for all public hostnames, domain expiry | Direct TLS check | 2 |
| 11 | **GravityZone** | Endpoints with threats/outdated, licenses | GravityZone API | 3 |
| 12 | **Microsoft 365** | Service health incidents, risky sign-ins per tenant | Graph | 3 |
| 13 | **Service Desk** | Open/overdue cases, waiting on client | ASD API | 2 |
| 14 | Wasabi, Let's Encrypt renewals, VCSP Pulse | Bucket/space, renewal success | API / logs | 3 |

## Dashboard (v1)

- **Morning summary bar**: counts of crit / warn / unknown, "last full refresh".
- **Client grid**: one card per client, worst status wins, with per-system chips.
- **System view**: one panel per source (PRTG, Backups, Network, Cloud, Phones, Apps).
- **Issue list**: every non-green item, sorted by severity then age, with link to source.
- **Acknowledge**: mark an item "known / working on it" with a note, so it stops
  shouting but stays visible. Optional ASD case link.
- **History**: 30-day status timeline per object (for "has this been flapping?").
- Auto-refresh; light Axus design (shadcn, orange accent), centered dialogs.

## Morning digest

7:00 AM ET email (and optional ntfy push) with the same issue list: "All clear" or the
list of problems. Only one message per morning.

## Status

- 2026-12-23: **Phase 1 LIVE** at https://ams.axustechnologies.com (hub box, compose `ams`).
  Working: PRTG, Web & certificates, AWS Lightsail, Azure (SP `axus-ams-reader`),
  Meraki (relay on mgmt01, cron */5), morning digest 07:00 ET to acarr@, acknowledgements,
  30-day history, Hub tile.
- 2026-12-23: Veeam VSPC (srv1) and VCC (srv2) relays installed with Andy's go-ahead
  (SYSTEM tasks, 15 min). Added per Andy: Service Desk "Open ticket" link, "Do not
  monitor" rules (always / outside hours), light/dark theme.

- 2026-12-23: Andy now reads ONLY the AMS digest; monitoring alert emails are auto-marked
  read by Outlook rules. Gap to close next (those emails are silenced but not yet in AMS):
  3CX notices, client Azure backup alerts (chcp/jtchs), ESO FortiGate.
  DONE same day: collector `mail` reads ams@ (hidden member of the noc@ group) via a
  Graph app limited by Exchange RBAC to Mail.Read on that mailbox (see README).

## Phases

1. **Foundation + core sources**: app skeleton, DB, SSO, ingest API, dashboard,
   PRTG, VSPC, Meraki relay, AWS, Azure, Axus product health checks, morning digest.
2. **3CX, email ingestion, cert/domain expiry, ASD cases, acknowledgements, history.**
3. **GravityZone, M365, Wasabi, remaining vendors; trend/reporting.**

## Decisions

- 2026-12-23 (Andy): AMS is a **Hub product**. The web app, DB and most collectors run
  on the **hub box**. **axus-mgmt01** runs only push relays for IP-locked sources
  (Meraki first), with no web service, so it stays app-free as designed.

- 2026-12-23 (Andy): alert mailbox = **noc@**.
- 2026-12-23 (Andy): use the **existing credentials**, even read/write ones. AMS code
  only ever makes read calls.
- 2026-12-23 (Andy): **Axus staff only, permanently.** Internal tool, no client access.
- Server: **axus-hub01** (52.22.69.65). Checked 12/23: 2 vCPU, 3.7 GB RAM (1.8 GB
  available), 4 GB swap, 36 GB disk free, 15 containers, load 0.15. Enough room for AMS.
