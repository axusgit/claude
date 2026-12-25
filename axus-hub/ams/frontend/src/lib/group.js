export function groupInfo(i) {
    if (i.system.startsWith("Veeam")) {
        const label = `${i.client} · ${i.system}`;
        return { key: label, label, pattern: "" };
    }
    const tokens = i.name
        .split(" › ")
        .map((t) => t.replace(/^[^:]*:\s+/, "").trim().split(/\s+/)[0] ?? "")
        .filter(Boolean);
    const seg = (t) => t.split("-").filter(Boolean);
    const device = [...tokens].reverse().find((t) => seg(t).length >= 3) ?? tokens.find((t) => seg(t).length >= 2);
    if (!device)
        return { key: `item:${i.id}`, label: i.name, pattern: i.name };
    const [first, site] = seg(device);
    const label = `${i.client.toUpperCase().replace(/\s+/g, "")}-${site.toUpperCase()}`;
    return { key: label, label, pattern: `${first}-${site}` };
}
// Keeps the incoming order (already sorted worst first): a group sits where its first item was.
export function groupItems(items) {
    const blocks = [];
    const byKey = new Map();
    for (const i of items) {
        const info = groupInfo(i);
        let b = byKey.get(info.key);
        if (!b) {
            b = { key: info.key, info, items: [] };
            byKey.set(info.key, b);
            blocks.push(b);
        }
        b.items.push(i);
    }
    return blocks;
}
