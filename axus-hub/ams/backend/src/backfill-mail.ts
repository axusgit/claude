// One-off: import alert emails exported elsewhere (JSON array of MailMsg on stdin)
// into mail_event. Duplicates (same internetMessageId) are ignored.
//   docker exec -i <ams> node dist/backfill-mail.js < export.json
import { pool } from "./db.js";
import { storeMessages, type MailMsg } from "./collectors/mail.js";

const chunks: Buffer[] = [];
for await (const c of process.stdin) chunks.push(c as Buffer);
const msgs = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MailMsg[];
const r = await storeMessages(msgs);
console.log(`read ${msgs.length}, stored ${r.parsed} events, ${r.skipped} not monitoring`);
await pool.end();
