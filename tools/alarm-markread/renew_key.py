#!/usr/bin/env python3
"""Self-renew the client secret of Entra app "Axus Alarm Mark-Read" (runs on axus-mgmt01).

Daily cron. When the newest secret has < RENEW_DAYS left (or --force), it:
  1. adds a new 2-year secret (Graph addPassword; app holds Application.ReadWrite.OwnedBy
     and is the owner of ONLY itself),
  2. writes it to /root/alarm-markread/config (config.prev kept until step 4 succeeds),
  3. proves the new secret works (token + read of acarr@ inbox), retrying while it propagates,
  4. only then removes the older secrets.
Any failure -> ntfy push to Andy's phone, and the old secret is left in place untouched.
Success -> one ntfy push with the new expiry date. Otherwise silent.
"""
import argparse, json, os, shutil, sys, time, urllib.request
from datetime import datetime, timedelta, timezone
import requests

HERE = os.path.dirname(os.path.abspath(__file__))
CONF = os.path.join(HERE, "config")
G = "https://graph.microsoft.com/v1.0"
RENEW_DAYS = 60
NTFY = "https://ntfy.hub.axustechnologies.com/axus-vms-5bb39d2597af"


def push(title, msg, prio="default"):
    try:
        req = urllib.request.Request(NTFY, data=msg.encode(), headers={"Title": title, "Priority": prio, "Tags": "key"})
        urllib.request.urlopen(req, timeout=20)
    except Exception as e:
        print("ntfy failed:", e)


def load():
    return dict(l.strip().split("=", 1) for l in open(CONF) if "=" in l)


def token(c, secret=None):
    r = requests.post(f"https://login.microsoftonline.com/{c['tenant']}/oauth2/v2.0/token", data={
        "client_id": c["client_id"], "client_secret": secret or c["client_secret"],
        "scope": "https://graph.microsoft.com/.default", "grant_type": "client_credentials"}, timeout=30)
    r.raise_for_status()
    return r.json()["access_token"]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--force", action="store_true", help="renew now regardless of expiry")
    ap.add_argument("--status", action="store_true", help="print secrets and expiry, change nothing")
    a = ap.parse_args()
    c = load()
    h = {"Authorization": "Bearer " + token(c), "Content-Type": "application/json"}
    app_url = f"{G}/applications(appId='{c['client_id']}')"
    r = requests.get(app_url + "?$select=id,passwordCredentials", headers=h, timeout=30)
    r.raise_for_status()
    creds = r.json()["passwordCredentials"]
    now = datetime.now(timezone.utc)
    end = lambda p: datetime.fromisoformat(p["endDateTime"].replace("Z", "+00:00"))
    newest = max(creds, key=end) if creds else None
    left = (end(newest) - now).days if newest else -1
    if a.status:
        for p in sorted(creds, key=end):
            print(f"{p['keyId']}  {p.get('displayName')}  expires {end(p):%Y-%m-%d}")
        print(f"days left on newest: {left}  (renews under {RENEW_DAYS})")
        return
    if left >= RENEW_DAYS and not a.force:
        return

    new = requests.post(app_url + "/addPassword", headers=h, timeout=30, data=json.dumps({"passwordCredential": {
        "displayName": f"mgmt01-auto-{now:%Y%m%d}", "endDateTime": (now + timedelta(days=730)).strftime("%Y-%m-%dT%H:%M:%SZ")}}))
    new.raise_for_status()
    new = new.json()

    ok = False
    for _ in range(20):                                   # allow up to ~10 min to propagate
        time.sleep(30)
        try:
            t = token(c, new["secretText"])
            requests.get(f"{G}/users/acarr@axustechnologies.com/mailFolders/inbox?$select=id",
                         headers={"Authorization": "Bearer " + t}, timeout=30).raise_for_status()
            ok = True
            break
        except Exception:
            pass
    if not ok:
        requests.post(app_url + "/removePassword", headers=h, timeout=30, data=json.dumps({"keyId": new["keyId"]}))
        raise RuntimeError("new secret never worked; removed it, old secret still in use")

    shutil.copy2(CONF, CONF + ".prev")
    c["client_secret"] = new["secretText"]
    tmp = CONF + ".tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write("".join(f"{k}={v}\n" for k, v in c.items()))
    os.replace(tmp, CONF)

    h = {"Authorization": "Bearer " + token(c), "Content-Type": "application/json"}
    for p in creds:
        if p["keyId"] != new["keyId"]:
            requests.post(app_url + "/removePassword", headers=h, timeout=30, data=json.dumps({"keyId": p["keyId"]})).raise_for_status()
    os.remove(CONF + ".prev")                             # old secret is revoked now
    exp = end(new)
    msg = f"Alarm mark-read key on axus-mgmt01 renewed. New key expires {exp:%b %d, %Y}."
    print(f"{datetime.now():%Y-%m-%d %H:%M} {msg}")
    push("Key renewed", msg, "low")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"{datetime.now():%Y-%m-%d %H:%M} ERROR {e}")
        push("Key renewal FAILED (mgmt01)",
             f"Alarm mark-read key renewal failed: {e}. It retries daily; the current key keeps working until it expires.", "high")
        sys.exit(1)
