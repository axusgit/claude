import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { config } from "./config.js";
import { pool } from "./db.js";
import { requireStaff } from "./identity.js";
import { getState, recordError } from "./store.js";
import { ingestPush, PULL, PUSH, runPull } from "./collectors/index.js";
import { buildDigest, sendDigest } from "./digest.js";
import { HM } from "./mutes.js";

function tokenOk(collector: string, auth: string | undefined): boolean {
  const want = config.ingestTokens[collector];
  const got = (auth ?? "").replace(/^Bearer\s+/i, "");
  if (!want || !got) return false;
  const a = Buffer.from(want);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function routes(app: FastifyInstance) {
  app.get("/api/health", async () => {
    let db = "down";
    try { await pool.query("select 1"); db = "up"; } catch { /* down */ }
    return { ok: true, service: "axus-ams", db };
  });

  app.get("/api/me", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    return { email: id.email, name: id.name };
  });

  app.get("/api/state", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    return getState();
  });

  app.get<{ Params: { id: string } }>("/api/items/:id/events", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    const r = await pool.query(
      "select at, old_status, new_status, summary from item_event where item_id = $1 and at > now() - interval '30 days' order by at desc limit 200",
      [req.params.id],
    );
    return { events: r.rows };
  });

  app.post<{ Params: { id: string }; Body: { note?: string } }>("/api/items/:id/ack", async (req, reply) => {
    const who = requireStaff(req, reply);
    if (!who) return;
    const note = String(req.body?.note ?? "").trim().slice(0, 500);
    if (!note) return reply.code(400).send({ error: "A note is required" });
    const it = await pool.query<{ status: string }>("select status from item where id = $1", [req.params.id]);
    if (!it.rows[0]) return reply.code(404).send({ error: "Not found" });
    if (it.rows[0].status === "ok") return reply.code(400).send({ error: "Item is OK" });
    await pool.query(
      `insert into ack (item_id, status, note, by_email, by_name) values ($1,$2,$3,$4,$5)
       on conflict (item_id) do update set status = excluded.status, note = excluded.note,
         by_email = excluded.by_email, by_name = excluded.by_name, at = now()`,
      [req.params.id, it.rows[0].status, note, who.email, who.name],
    );
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/items/:id/ack", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    await pool.query("delete from ack where item_id = $1", [req.params.id]);
    return { ok: true };
  });

  // "Do not monitor" rules (see mutes.ts).
  app.post<{ Body: { pattern?: string; note?: string; mode?: string; start_hm?: string; end_hm?: string; weekdays_only?: boolean } }>(
    "/api/mutes", async (req, reply) => {
      const who = requireStaff(req, reply);
      if (!who) return;
      const b = req.body ?? {};
      const pattern = String(b.pattern ?? "").trim().slice(0, 200);
      const note = String(b.note ?? "").trim().slice(0, 500);
      const mode = b.mode === "hours" ? "hours" : "always";
      if (pattern.length < 3) return reply.code(400).send({ error: "The name match must be at least 3 characters" });
      if (!note) return reply.code(400).send({ error: "A note is required" });
      let start: string | null = null, end: string | null = null;
      if (mode === "hours") {
        start = String(b.start_hm ?? ""); end = String(b.end_hm ?? "");
        if (!HM.test(start) || !HM.test(end) || start === end) return reply.code(400).send({ error: "Enter valid start and end times" });
      }
      const r = await pool.query<{ id: number }>(
        `insert into mute (pattern, note, mode, start_hm, end_hm, weekdays_only, by_email, by_name)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [pattern, note, mode, start, end, mode === "hours" && !!b.weekdays_only, who.email, who.name],
      );
      return { ok: true, id: r.rows[0].id };
    });

  app.delete<{ Params: { id: string } }>("/api/mutes/:id", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    await pool.query("delete from mute where id = $1", [Number(req.params.id) || 0]);
    return { ok: true };
  });

  // Run a pull collector now (the Refresh button).
  app.post<{ Params: { name: string } }>("/api/collectors/:name/run", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    const c = PULL.find((p) => p.name === req.params.name && p.enabled());
    if (!c) return reply.code(404).send({ error: "Not a pull collector" });
    await runPull(c);
    return { ok: true };
  });

  app.get("/api/digest/preview", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    const d = await buildDigest();
    reply.header("Content-Type", "text/html; charset=utf-8");
    return d.html.replace("cid:axuslogo", "/axus-logo.png");
  });

  app.post("/api/digest/send", async (req, reply) => {
    if (!requireStaff(req, reply)) return;
    return sendDigest();
  });

  // Relays push here (no SSO; per-relay bearer token). Body = raw source data,
  // or {"error": "..."} when the relay itself could not read its source.
  app.post<{ Params: { collector: string }; Body: Record<string, unknown> }>(
    "/api/ingest/:collector",
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const name = req.params.collector;
      if (!PUSH.some((p) => p.name === name)) return reply.code(404).send({ error: "Unknown collector" });
      if (!tokenOk(name, req.headers.authorization)) return reply.code(401).send({ error: "Bad token" });
      if (req.body && typeof req.body.error === "string") {
        await recordError(name, `relay: ${req.body.error}`);
        return { ok: true, recorded: "error" };
      }
      try {
        return { ok: true, ...(await ingestPush(name, req.body)) };
      } catch (e) {
        await recordError(name, e);
        return reply.code(422).send({ error: e instanceof Error ? e.message : String(e) });
      }
    },
  );
}
