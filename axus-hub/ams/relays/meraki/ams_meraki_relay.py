#!/usr/bin/env python3
"""AMS Meraki relay (runs on axus-mgmt01, the only IP on the Meraki API allowlist).

READ-ONLY: only GET calls to the Meraki Dashboard API. Reads every org the key
can see (networks, device statuses, appliance uplink statuses, license overview) and pushes the
raw data to AMS, which does all the interpretation.

Files (root-only):
  /root/meraki/api_key   Meraki key (existing, shared with loginsecurity.py)
  /root/ams/token        AMS ingest token for collector "meraki"
Cron (root): */5 * * * * /usr/bin/python3 /root/ams/ams_meraki_relay.py >> /var/log/ams-meraki-relay.log 2>&1
"""
import json
import sys
import time
import urllib.error
import urllib.request

API = "https://api.meraki.com/api/v1"
AMS_URL = "https://ams.axustechnologies.com/api/ingest/meraki"
KEY = open("/root/meraki/api_key").read().strip()
TOKEN = open("/root/ams/token").read().strip()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # Meraki redirects to shard hosts; urllib drops the auth header on redirect,
    # so follow them by hand.
    def redirect_request(self, *a, **k):
        return None


opener = urllib.request.build_opener(NoRedirect)


def get(path):
    """GET with pagination (Link: rel=next), manual redirects and 429 backoff."""
    url = path if path.startswith("http") else API + path
    out = []
    for _ in range(100):
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + KEY, "Accept": "application/json"})
        try:
            with opener.open(req, timeout=30) as r:
                data = json.load(r)
                link = r.headers.get("Link", "")
        except urllib.error.HTTPError as e:
            if e.code in (301, 302, 307, 308):
                url = e.headers["Location"]
                continue
            if e.code == 429:
                time.sleep(int(e.headers.get("Retry-After", "2")))
                continue
            raise RuntimeError("HTTP %s on %s: %s" % (e.code, path, e.read()[:200].decode("utf8", "replace")))
        if not isinstance(data, list):
            return data
        out.extend(data)
        nxt = [p.split(";")[0].strip(" <>") for p in link.split(",") if 'rel=next' in p]
        if not nxt:
            return out
        url = nxt[0]
    return out


LIC_CACHE = "/root/ams/license-cache.json"


def license_overview(org_id):
    try:
        cache = json.load(open(LIC_CACHE))
    except Exception:
        cache = {}
    hit = cache.get(org_id)
    if hit and time.time() - hit["at"] < 3600:
        return hit["data"]
    data = get("/organizations/%s/licenses/overview" % org_id)
    cache[org_id] = {"at": time.time(), "data": data}
    json.dump(cache, open(LIC_CACHE, "w"))
    return data


def main():
    payload = {"orgs": []}
    try:
        orgs = get("/organizations")
    except Exception as e:  # report the relay's own failure to AMS
        push({"error": "list organizations: %s" % e})
        return 1
    for o in orgs:
        entry = {"id": o["id"], "name": o["name"], "networks": [], "devices": [], "uplinks": []}
        try:
            entry["networks"] = [{"id": n["id"], "name": n["name"], "url": n.get("url")}
                                 for n in get("/organizations/%s/networks?perPage=1000" % o["id"])]
            entry["devices"] = get("/organizations/%s/devices/statuses?perPage=1000" % o["id"])
            try:
                entry["uplinks"] = get("/organizations/%s/appliance/uplink/statuses?perPage=1000" % o["id"])
            except RuntimeError as e:
                if "HTTP 404" not in str(e):  # orgs without MX appliances
                    raise
        except Exception as e:
            entry["error"] = str(e)[:300]
        # Co-term license overview, refreshed hourly (it changes rarely).
        try:
            entry["license"] = license_overview(o["id"])
        except Exception as e:
            entry["licenseError"] = str(e)[:200]
        payload["orgs"].append(entry)
    r = push(payload)
    print(time.strftime("%Y-%m-%d %H:%M:%S"), "pushed", len(payload["orgs"]), "orgs:", r)
    return 0


def push(body):
    req = urllib.request.Request(
        AMS_URL, data=json.dumps(body).encode(), method="POST",
        headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read().decode()[:300]
    except urllib.error.HTTPError as e:
        return "HTTP %s %s" % (e.code, e.read()[:300].decode("utf8", "replace"))


if __name__ == "__main__":
    sys.exit(main())
