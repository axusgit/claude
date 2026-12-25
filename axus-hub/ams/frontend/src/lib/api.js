async function call(method, url, body) {
    const r = await fetch(url, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        credentials: "same-origin",
    });
    if (!r.ok) {
        let msg = `HTTP ${r.status}`;
        try {
            msg = (await r.json()).error ?? msg;
        }
        catch { /* not json */ }
        throw new Error(msg);
    }
    return r.json();
}
export const api = {
    me: () => call("GET", "/api/me"),
    state: () => call("GET", "/api/state"),
    events: (id) => call("GET", `/api/items/${encodeURIComponent(id)}/events`),
    ack: (id, note) => call("POST", `/api/items/${encodeURIComponent(id)}/ack`, { note }),
    unack: (id) => call("DELETE", `/api/items/${encodeURIComponent(id)}/ack`),
    mute: (m) => call("POST", "/api/mutes", m),
    unmute: (id) => call("DELETE", `/api/mutes/${id}`),
    runCollector: (name) => call("POST", `/api/collectors/${name}/run`),
    sendDigest: () => call("POST", "/api/digest/send"),
};
export const SEVERITY = { ok: 0, unknown: 1, warn: 2, crit: 3 };
export const STATUS_LABEL = { ok: "OK", warn: "Warning", crit: "Critical", unknown: "No data" };
export const CATEGORY_LABEL = {
    network: "Network",
    backups: "Backups",
    cloud: "Cloud",
    phones: "Phones",
    apps: "Apps & sites",
    monitoring: "Monitoring",
};
