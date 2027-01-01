import fs from "fs"; import os from "os"; import path from "path"; import assert from "assert"; import { Store } from "./store.js";
const d = fs.mkdtempSync(path.join(os.tmpdir(), "wga-")), G = "1@g.us";
const m = (id, t, message, jid = G) => ({ key: { remoteJid: jid, id, participant: "a@lid" }, messageTimestamp: t, message });
let s = new Store(d);
assert.equal(s.save([m("a", 100, { conversation: "hola" }), m("a", 100, { conversation: "hola" }), m("b", 50, { imageMessage: { caption: "foto" } }),
  m("c", 60, { conversation: "x" }, "other@g.us"), m("d", 70, { protocolMessage: {} }), m("e", 80, null),
  m("f", { toNumber: () => 90 }, { ephemeralMessage: { message: { extendedTextMessage: { text: "efi", contextInfo: { stanzaId: "a" } } } } })], G, "t"), 3);
s.writeStatus({ groupId: G }); fs.appendFileSync(s.file, '{"id":"torn');
s = new Store(d); assert.equal(s.seen.size, 3); assert.equal(s.oldest.id, "b"); assert.equal(s.extra.groupId, G);
assert.equal(s.save([m("a", 100, { conversation: "hola" }), m("z", 200, { conversation: "ñ" })], G, "t"), 1);
s = new Store(d); assert.equal(s.seen.size, 4); console.log(fs.readFileSync(s.file, "utf8")); console.log("PASS");
fs.rmSync(d, { recursive: true });
