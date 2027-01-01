// Saves one WhatsApp group. Read-only: never sends chat messages or read receipts.
// Own linked device, own login (auth/). Unrelated to whatsapp-autoreply.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pino from "pino";
import QRCode from "qrcode";
import makeWASocket, { useMultiFileAuthState, Browsers, DisconnectReason } from "baileys";
import { Store } from "./store.js";

const GROUP = "Los del pre";
const here = path.dirname(fileURLToPath(import.meta.url));
const QR = path.join(here, "qr.png");
const norm = (s) => String(s || "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[${new Date().toLocaleString("en-US", { timeZone: "America/New_York" })}]`, ...a);

const store = new Store(path.join(here, "data"));
let groupId = store.extra.groupId || null;
let pending = [];            // history received before we know the group's id
let sock = null, lastHistoryAt = 0, walking = false, closes = 0;

function take(msgs, source) {
  if (!groupId) {
    // Keep group messages only; anything from other chats is dropped here.
    pending.push(...msgs.filter((m) => m?.key?.remoteJid?.endsWith("@g.us")).map((m) => [m, source]));
    return 0;
  }
  return store.save(msgs, groupId, source);
}

async function findGroup() {
  while (!groupId) {
    const s = sock;
    try {
      const hits = Object.values(await s.groupFetchAllParticipating()).filter((g) => norm(g.subject) === norm(GROUP));
      if (hits.length > 1) log(`WARNING: ${hits.length} groups have that name; using the most recently created.`);
      hits.sort((a, b) => (b.creation || 0) - (a.creation || 0));
      if (hits[0]) {
        groupId = hits[0].id;
        store.writeStatus({ groupId, groupName: hits[0].subject, matches: hits.length,
          groupCreated: hits[0].creation ? new Date(hits[0].creation * 1000).toISOString() : null });
        log(`Found "${hits[0].subject}" (created ${store.extra.groupCreated}).`);
        const p = pending; pending = [];
        for (const [m, src] of p) store.save([m], groupId, src);
        log("Saved so far:", store.range());
        return;
      }
      log(`Group "${GROUP}" not found yet; retrying.`);
    } catch (e) { log("Group lookup error:", e.message || e); }
    if (s !== sock) return;
    await sleep(30000);
  }
}

// After the first history arrives, ask the phone for older messages page by page.
async function walkBack() {
  if (walking || store.extra.historyDone) return;
  walking = true;
  try {
    while (!groupId || !store.oldest || Date.now() - lastHistoryAt < 90000) await sleep(5000);
    log("First history received:", store.range(), "- asking the phone for older messages.");
    let misses = 0;
    while (misses < 4) {
      const before = store.oldest;
      try {
        await sock.fetchMessageHistory(50, { remoteJid: groupId, id: before.id, fromMe: before.fromMe }, before.t * 1000);
      } catch (e) { log("Older-history request error:", e.message || e); }
      for (let i = 0; i < 45 && store.oldest === before; i++) await sleep(1000);
      if (store.oldest === before) { misses++; await sleep(10000); }
      else { misses = 0; await sleep(4000); }
    }
    store.writeStatus({ historyDone: new Date().toISOString() });
    log("No older messages came back after 4 tries. FINISHED:", store.range());
  } finally { walking = false; }
}

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(here, "auth"));
  const s = sock = makeWASocket({
    auth: state, logger: pino({ level: "error" }),
    browser: Browsers.macOS("Desktop"), syncFullHistory: true,
    shouldSyncHistoryMessage: () => true,       // include the FULL history chunks
    markOnlineOnConnect: false,                 // phone keeps its notifications
    shouldIgnoreJid: (j) => !!groupId && /@(g\.us|newsletter|broadcast)$/.test(j) && j !== groupId,
  });
  s.ev.on("creds.update", saveCreds);
  s.ev.on("connection.update", async (u) => {
    if (u.qr) { await QRCode.toFile(QR, u.qr, { width: 400 }); log("QR ready"); }
    if (u.connection === "open") {
      closes = 0; fs.rmSync(QR, { force: true });
      log("LINKED and connected.");
      lastHistoryAt = Date.now();
      findGroup().then(walkBack).catch((e) => log("History error:", e.message || e));
    }
    if (u.connection === "close" && s === sock) {
      const code = u.lastDisconnect?.error?.output?.statusCode;
      log("Connection closed, code", code);
      if (code === DisconnectReason.loggedOut || code === DisconnectReason.connectionReplaced) {
        log("Needs attention: unlinked or replaced. Stopping."); process.exit(3);
      }
      if (!state.creds.me && ++closes > 12) { log("QR never scanned. Stopping."); process.exit(3); }
      setTimeout(() => connect().catch(fatal), code === DisconnectReason.restartRequired ? 500 : 5000);
    }
  });
  s.ev.on("messaging-history.set", ({ messages, syncType, progress }) => {
    lastHistoryAt = Date.now();
    const n = take(messages, "history");
    log(`History chunk type ${syncType} progress ${progress}: ${n} new for this group.`);
  });
  s.ev.on("messages.upsert", ({ messages }) => { const n = take(messages, "live"); if (n) log(`Saved ${n} new.`); });
  s.ev.on("messages.update", (ups) => take(ups.filter((u) => u.update?.message && u.update?.messageTimestamp)
    .map((u) => ({ ...u.update, key: u.key })), "live"));
}
const fatal = (e) => { log("Fatal:", e?.stack || e); process.exit(1); };
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { sock?.end(undefined); } catch {} setTimeout(() => process.exit(0), 1000); });
log(`Starting saver for "${GROUP}". Already saved: ${store.range()}`);
connect().catch(fatal);
