#!/usr/bin/env python3
"""Mark monitoring alarm emails READ in acarr@ during QUIET hours (runs on axus-mgmt01).

Quiet hours: weeknights 6PM -> 6AM ET, and the whole weekend Friday 6PM -> Monday 6AM.
Alarms Monday-Friday 6AM-6PM are never touched, so they flow as normal.
Andy reads the AMS 6AM morning check instead of overnight/weekend alarm mail.

Cron (root): */15 * * * *  and  55 5 * * *   (box clock is America/New_York)
Auth: Entra app "Axus Alarm Mark-Read" (client credentials). Exchange RBAC for Applications:
role "Application Mail.ReadWrite" scoped to management scope "Alarm mark-read: acarr only",
so the app can touch NO other mailbox.  Config: /root/alarm-markread/config (chmod 600).

  --dry-run           list matches, change nothing
  --at "YYYY-MM-DD HH:MM" pretend it is that ET time
  --window-only       print the window and exit
"""
import argparse, json, os, sys, time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
import requests

ET = ZoneInfo("America/New_York")
HERE = os.path.dirname(os.path.abspath(__file__))
CONF = os.path.join(HERE, "config")
STATE = os.path.join(HERE, "state")
MAILBOX = "acarr@axustechnologies.com"
G = "https://graph.microsoft.com/v1.0"

SENDERS = {s.lower() for s in [
    "alerts-noreply@meraki.com", "reports-mailer@meraki.com", "noreply@3cx.net",
    "DoNotReply@notification.fortinet.net", "noreply-gzc@info.bitdefender.com"]}
SUBJECTS = [s.lower() for s in [
    "[PRTG Network Monitor", "3CX Alert:", ", Alarm: ", "3CX Notification:", "Azure Monitor alert",
    "Veeam Cloud Connect daily report", "Backup Configuration Job", "Software Updates Summary",
    "Wasabi Daily Usage Report", "Summary report for network", "ESO FortiGate:", "GravityZone",
    "Active alarms summary"]]
NEVER = ["ams morning check"]
SKIP_FOLDERS = ["deleteditems", "sentitems", "drafts", "outbox", "junkemail"]

import re
SD_RE = re.compile(r"\[(New|Reply|Update|Closed)[^\]]*\]|\bT-\d{4,}\b", re.I)


def is_alarm(m):
    s = (m.get("subject") or "")
    sl = s.lower()
    if any(n in sl for n in NEVER):
        return False
    if re.match(r"^re:", s, re.I) or SD_RE.search(s):
        return False                                  # Service Desk / replies stay unread
    addr = (((m.get("from") or {}).get("emailAddress") or {}).get("address") or "").lower()
    return addr in SENDERS or any(t in sl for t in SUBJECTS)


def window(now):
    """(from, to, daytime) for the current or just-ended quiet window, ET-aware."""
    d0 = now.replace(hour=0, minute=0, second=0, microsecond=0)
    dow = now.isoweekday()  # 1 Mon .. 7 Sun
    if dow in (6, 7):                                  # weekend: since Friday 6PM
        return d0 - timedelta(days=dow - 5) + timedelta(hours=18), now, False
    if now.hour >= 18:                                 # weeknight evening
        return d0 + timedelta(hours=18), now, False
    back = 3 if dow == 1 else 1                        # Monday -> since Friday 6PM
    frm = d0 - timedelta(days=back) + timedelta(hours=18)
    if now.hour < 6:
        return frm, now, False
    return frm, d0 + timedelta(hours=6), True          # daytime: catch-up pass only


def token(c):
    r = requests.post(f"https://login.microsoftonline.com/{c['tenant']}/oauth2/v2.0/token", data={
        "client_id": c["client_id"], "client_secret": c["client_secret"],
        "scope": "https://graph.microsoft.com/.default", "grant_type": "client_credentials"}, timeout=30)
    r.raise_for_status()
    return r.json()["access_token"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--at")
    ap.add_argument("--window-only", action="store_true")
    a = ap.parse_args()
    now = datetime.strptime(a.at, "%Y-%m-%d %H:%M").replace(tzinfo=ET) if a.at else datetime.now(ET)
    frm, to, daytime = window(now)
    if a.window_only:
        print(f"{now:%a %m/%d %H:%M} -> {frm:%a %m/%d %H:%M} .. {to:%a %m/%d %H:%M}")
        return
    if daytime and not a.dry_run and os.path.exists(STATE) and open(STATE).read().strip() == to.isoformat():
        return                                         # this window already handled

    c = dict(l.strip().split("=", 1) for l in open(CONF) if "=" in l)
    h = {"Authorization": "Bearer " + token(c)}
    base = f"{G}/users/{MAILBOX}"
    skip = set()
    for wk in SKIP_FOLDERS:
        r = requests.get(f"{base}/mailFolders/{wk}?$select=id", headers=h, timeout=30)
        if r.ok:
            skip.add(r.json()["id"])

    utc = lambda t: t.astimezone(ZoneInfo("UTC")).strftime("%Y-%m-%dT%H:%M:%SZ")
    url = (f"{base}/messages?$filter=isRead eq false and receivedDateTime ge {utc(frm)} "
           f"and receivedDateTime lt {utc(to)}&$select=id,subject,from,receivedDateTime,parentFolderId&$top=100")
    hits = []
    while url:
        r = requests.get(url, headers=h, timeout=60)
        r.raise_for_status()
        j = r.json()
        hits += [m for m in j.get("value", []) if m.get("parentFolderId") not in skip and is_alarm(m)]
        url = j.get("@odata.nextLink")

    done = 0
    if a.dry_run:
        for m in hits:
            print("  would mark:", m["receivedDateTime"], m.get("subject"))
    else:
        for i in range(0, len(hits), 20):
            reqs = [{"id": str(k), "method": "PATCH", "url": f"/users/{MAILBOX}/messages/{m['id']}",
                     "headers": {"Content-Type": "application/json"}, "body": {"isRead": True}}
                    for k, m in enumerate(hits[i:i + 20])]
            r = requests.post(f"{G}/$batch", headers={**h, "Content-Type": "application/json"},
                              data=json.dumps({"requests": reqs}), timeout=60)
            r.raise_for_status()
            done += sum(1 for x in r.json().get("responses", []) if x.get("status") == 200)
        if daytime:
            open(STATE, "w").write(to.isoformat())
    if hits or a.dry_run or now.hour == 5:
        print(f"{datetime.now(ET):%Y-%m-%d %H:%M} window {frm:%m/%d %H:%M}-{to:%m/%d %H:%M}: "
              f"{'would mark' if a.dry_run else 'marked'} {len(hits) if a.dry_run else done} read"
              + (f" of {len(hits)}" if not a.dry_run and done != len(hits) else ""))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"{datetime.now(ET):%Y-%m-%d %H:%M} ERROR {e}")
        sys.exit(1)
