import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { pool } from "../db.js";
import { config } from "../config.js";
import { getIdentity, hasEsignAccess, type Identity } from "../identity.js";
import { sealPdf, type SealField, type SealRecipient } from "../seal.js";
import { sendSigningInvite, sendPendingReminder, sendCompleted, sendCopy } from "../mail.js";
import { generateBaaPdf, etTodayLong } from "../baapdf.js";
import { generateCocPdf } from "../cocpdf.js";
import { generateSlaPdf } from "../slapdf.js";
import { envelopeDocName } from "../docname.js";
import { pinDocxPagination } from "../docxpaginate.js";
import { PDFDocument } from "pdf-lib";
import { isOnCallQuote, notifyOnCallQuoteCompleted, notifyEnvelopeCallback } from "../oncall.js";
import { logActivity, renameActivity } from "./activity.js";

function requireStaff(req: FastifyRequest, reply: FastifyReply): Identity | null {
  const id = getIdentity(req);
  if (!id || !hasEsignAccess(id)) {
    reply.code(403).send({ error: "Forbidden" });
    return null;
  }
  return id;
}

// Convert a Word/other document to PDF via Gotenberg (LibreOffice). Returns the
// stored PDF filename, or null if conversion failed.
async function convertToPdf(
  inputPath: string,
  originalName: string,
  envId: string,
): Promise<string | null> {
  try {
    let buf: Buffer = await readFile(inputPath);
    // Keep Word's page breaks: LibreOffice otherwise re-flows "Enter-padded"
    // sections onto different pages than Word shows (see docxpaginate.ts).
    if (/\.docx$/i.test(originalName)) buf = await pinDocxPagination(buf);
    const form = new FormData();
    form.append("files", new Blob([new Uint8Array(buf)]), originalName);
    // Keep the TOC page numbers Word saved instead of LibreOffice recomputing them.
    form.append("updateIndexes", "false");
    const res = await fetch(`${config.gotenbergUrl}/forms/libreoffice/convert`, {
      method: "POST",
      body: form,
    });
    if (!res.ok) return null;
    const pdf = Buffer.from(await res.arrayBuffer());
    const out = `${envId}-doc.pdf`;
    await writeFile(join(config.storageDir, out), pdf);
    return out;
  } catch {
    return null;
  }
}

export async function envelopeRoutes(app: FastifyInstance) {
  // List envelopes (most recent first).
  app.get("/", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const q = req.query as { archived?: string; deleted?: string };
    const deleted = q.deleted === "true";
    // Recycle Bin lists soft-deleted docs; Documents/Archive exclude them.
    const where = deleted ? "e.deleted = true" : "e.archived = $1 and e.deleted = false";
    const params = deleted ? [] : [q.archived === "true"];
    const { rows } = await pool.query(
      `select e.id, e.title, e.status, e.created_by, e.created_at, e.sent_at, e.completed_at,
              e.pdf_file, e.doc_type, e.company, e.archived, e.archived_at, e.deleted, e.deleted_at,
              e.contract_expires_on::text as contract_expires_on, e.contract_reminder_weeks,
              e.contract_reminder_sent_at, e.invoice_number,
              coalesce((
                select json_agg(json_build_object('name', r.name, 'status', r.status) order by r.sign_order)
                from recipient r where r.envelope_id = e.id
              ), '[]') as recipients
       from envelope e where ${where} order by e.created_at desc limit 500`,
      params,
    );
    return { envelopes: rows };
  });

  // Create a draft envelope.
  app.post("/", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const body = (req.body ?? {}) as {
      title?: string;
      doc_type?: string;
      company?: string;
      doc_number?: string;
      reminder_interval?: string;
    };
    const title = (body.title ?? "Untitled document").toString().trim().slice(0, 200) || "Untitled document";
    const docType = body.doc_type?.trim() || null;
    const company = body.company?.trim() || null;
    const docNumber = body.doc_number?.trim() || null;
    const reminder = body.reminder_interval?.trim() || null;
    const { rows } = await pool.query(
      `insert into envelope (title, created_by, doc_type, company, doc_number, reminder_interval)
       values ($1, $2, $3, $4, $5, $6) returning *`,
      [title, id.email, docType, company, docNumber, reminder],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'created', $3)`,
      [rows[0].id, id.email, title],
    );
    logActivity(id.email, "Created document", title, rows[0].id);
    return reply.code(201).send({ envelope: rows[0] });
  });

  // Create a document FROM A CUSTOMER-SIGNED COPY that was exchanged outside
  // eSign (e.g. the customer asked for a PDF by email, signed it and sent it
  // back). Works for every document type. The returned PDF becomes the working
  // document; the customer is recorded as an offline signer; the document sits
  // at 'partially_completed' until Axus signs it in-app (Sign as Axus), which
  // then completes it. offline_record = true ⇒ NO email is sent at any step
  // (no invites, no reminders, no completion notices). No sent_at, so the
  // expiry cron never touches it.
  app.post("/offline-signed", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const file = await req.file();
    if (!file) return reply.code(400).send({ error: "No file uploaded" });
    const fv = (k: string): string => {
      const f = (file.fields as Record<string, unknown>)[k] as { value?: unknown } | undefined;
      return f && typeof f.value === "string" ? f.value.trim() : "";
    };
    const ext = (file.filename.split(".").pop() ?? "").toLowerCase();
    if (ext !== "pdf") {
      file.file.resume();
      return reply.code(415).send({ error: "Please upload a PDF of the customer-signed document." });
    }
    const docType = fv("doc_type") || null;
    const company = fv("company") || null;
    const docNumber = fv("doc_number") || null;
    const signerName = fv("signer_name").slice(0, 200);
    const signerEmail = fv("signer_email").slice(0, 200);
    if (!company) {
      file.file.resume();
      return reply.code(400).send({ error: "Company is required." });
    }
    if (!signerName) {
      file.file.resume();
      return reply.code(400).send({ error: "Enter the name of the customer who signed." });
    }
    // Same naming as a normal upload: the file name (sans extension) is the title
    // unless staff typed one.
    const title =
      (fv("title") || file.filename.replace(/\.[^.]+$/, "").trim()).slice(0, 200) || "Untitled document";

    const { rows } = await pool.query(
      `insert into envelope (title, created_by, doc_type, company, doc_number, status, offline_record)
       values ($1, $2, $3, $4, $5, 'partially_completed', true) returning id`,
      [title, id.email, docType, company, docNumber],
    );
    const envId = rows[0].id as string;
    const stored = `${envId}-signed.pdf`;
    try {
      await pipeline(file.file, createWriteStream(join(config.storageDir, stored)));
    } catch (err) {
      await pool.query(`delete from envelope where id = $1`, [envId]);
      throw err;
    }
    await pool.query(`update envelope set source_file = $1, pdf_file = $1 where id = $2`, [stored, envId]);
    // The customer: signed on paper (no electronic consent ⇒ the certificate
    // marks them as an offline signer).
    await pool.query(
      `insert into recipient (envelope_id, name, email, role, sign_order, status, signed_at)
       values ($1, $2, $3, 'signer', 1, 'signed', now())`,
      [envId, signerName, signerEmail],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'created', $3)`,
      [envId, id.email, `${title} (from customer-signed copy, no notifications)`],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'uploaded', $3)`,
      [envId, id.email, `Customer-signed copy uploaded: ${file.filename}`],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'signed', $3)`,
      [envId, signerEmail || signerName, `${signerName} — signed offline (copy exchanged outside eSign)`],
    );
    logActivity(id.email, "Created document from customer-signed copy", title, envId);
    const env = await pool.query(`select * from envelope where id = $1`, [envId]);
    return reply.code(201).send({ envelope: env.rows[0] });
  });

  // Update envelope settings (currently: sequential signing order).
  app.patch("/:id", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as {
      sequential?: boolean;
      doc_type?: string;
      company?: string;
      title?: string;
      reminder_interval?: string;
      reminder_time?: string;
      reminder_dow?: number;
      reminder_dom?: number;
      contract_expires_on?: string | null;
      contract_reminder_weeks?: number | null;
      invoice_number?: string | null;
    };
    // Invoice # — only for a Completed document (enforced here, not just in the UI).
    if (body.invoice_number !== undefined) {
      const st = await pool.query(`select status, title, invoice_number from envelope where id = $1`, [envId]);
      if (!st.rowCount) return reply.code(404).send({ error: "Not found" });
      if (st.rows[0].status !== "completed") {
        return reply.code(409).send({ error: "An invoice number can only be entered on a Completed document." });
      }
      const inv = (body.invoice_number ?? "").toString().trim().slice(0, 60) || null;
      if (inv !== (st.rows[0].invoice_number ?? null)) {
        await pool.query(`update envelope set invoice_number = $1 where id = $2`, [inv, envId]);
        await pool.query(
          `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'invoice_set', $3)`,
          [envId, id.email, inv ? `Invoice # ${inv}` : "Invoice # cleared"],
        );
        logActivity(id.email, inv ? `Set invoice # ${inv}` : "Cleared invoice #", st.rows[0].title, envId);
      }
    }
    // Contract Expiration Reminder. Changing either value re-arms the reminder.
    if (body.contract_expires_on !== undefined || body.contract_reminder_weeks !== undefined) {
      const cur = await pool.query(
        `select contract_expires_on::text as d, contract_reminder_weeks as w from envelope where id = $1`,
        [envId],
      );
      if (!cur.rowCount) return reply.code(404).send({ error: "Not found" });
      let d: string | null = cur.rows[0].d;
      let w: number | null = cur.rows[0].w;
      if (body.contract_expires_on !== undefined) {
        const v = (body.contract_expires_on ?? "").trim();
        if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
          return reply.code(400).send({ error: "Expiration date must be YYYY-MM-DD." });
        }
        d = v || null;
      }
      if (body.contract_reminder_weeks !== undefined) {
        const n = body.contract_reminder_weeks;
        if (n !== null && !(Number.isInteger(n) && n >= 1 && n <= 8)) {
          return reply.code(400).send({ error: "Reminder must be 1 to 8 weeks before expiration." });
        }
        w = n;
      }
      await pool.query(
        `update envelope set contract_expires_on = $1, contract_reminder_weeks = $2,
           contract_reminder_sent_at = null where id = $3`,
        [d, w, envId],
      );
      const label = !d && !w ? "Not applicable" : `${d ?? "no date"}${w ? `, remind ${w} week(s) before` : ", no reminder"}`;
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'expiration_set', $3)`,
        [envId, id.email, `Contract expiration: ${label}`],
      );
    }
    if (body.reminder_interval !== undefined) {
      await pool.query(`update envelope set reminder_interval = $1 where id = $2`, [
        body.reminder_interval?.trim() || null,
        envId,
      ]);
    }
    if (body.reminder_time !== undefined) {
      await pool.query(`update envelope set reminder_time = $1 where id = $2`, [
        body.reminder_time || null,
        envId,
      ]);
    }
    if (body.reminder_dow !== undefined) {
      await pool.query(`update envelope set reminder_dow = $1 where id = $2`, [body.reminder_dow, envId]);
    }
    if (body.reminder_dom !== undefined) {
      await pool.query(`update envelope set reminder_dom = $1 where id = $2`, [body.reminder_dom, envId]);
    }
    if (typeof body.sequential === "boolean") {
      await pool.query(`update envelope set sequential = $1 where id = $2`, [body.sequential, envId]);
    }
    if (body.title !== undefined && body.title.trim()) {
      const newTitle = body.title.trim().slice(0, 200);
      await pool.query(`update envelope set title = $1 where id = $2`, [newTitle, envId]);
      renameActivity(envId, newTitle);
    }
    if (body.doc_type !== undefined) {
      await pool.query(`update envelope set doc_type = $1 where id = $2`, [body.doc_type?.trim() || null, envId]);
    }
    if (body.company !== undefined) {
      await pool.query(`update envelope set company = $1 where id = $2`, [body.company?.trim() || null, envId]);
    }
    const { rows } = await pool.query(`select * from envelope where id = $1`, [envId]);
    if (!rows.length) return reply.code(404).send({ error: "Not found" });
    return { envelope: rows[0] };
  });

  // Delete an envelope (and its recipients/fields/events + stored files).
  // Soft-delete: move a document to the Recycle Bin. After 90 days it is
  // auto-moved to the Archive (never destroyed) — see runReminders(). Only the
  // explicit "purge" action permanently removes a document.
  app.delete("/:id", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const r = await pool.query(
      `update envelope set deleted = true, deleted_at = now() where id = $1 and deleted = false returning title`,
      [envId],
    );
    if (!r.rowCount) return reply.code(404).send({ error: "Not found" });
    logActivity(id.email, "Moved to Recycle Bin", r.rows[0].title, envId);
    return { ok: true };
  });

  // Restore a document from the Recycle Bin back to the Documents tab (also
  // clears archived so it lands in Documents, not Archive).
  app.post("/:id/restore", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const r = await pool.query(
      `update envelope set deleted = false, deleted_at = null, archived = false, archived_at = null where id = $1 returning title`,
      [envId],
    );
    if (!r.rowCount) return reply.code(404).send({ error: "Not found" });
    logActivity(id.email, "Restored from Recycle Bin", r.rows[0].title, envId);
    return { ok: true };
  });

  // Archive a single document (e.g. straight from the Recycle Bin) — moves it to
  // the Archive tab and out of the bin (clears deleted).
  app.post("/:id/archive", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const r = await pool.query(
      `update envelope set archived = true, archived_at = now(), deleted = false, deleted_at = null where id = $1 returning title`,
      [envId],
    );
    if (!r.rowCount) return reply.code(404).send({ error: "Not found" });
    logActivity(id.email, "Archived document", r.rows[0].title, envId);
    return { ok: true };
  });

  // Permanently delete a document (from the Recycle Bin) — removes files + all
  // rows (recipients/fields/events cascade). Irreversible.
  app.delete("/:id/purge", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(
      `select title, source_file, pdf_file, sealed_file from envelope where id = $1`,
      [envId],
    );
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const r = env.rows[0];
    for (const f of [r.source_file, r.pdf_file, r.sealed_file]) {
      if (!f) continue;
      const p = join(config.storageDir, f);
      try {
        if (existsSync(p)) await unlink(p);
      } catch {
        /* best effort */
      }
    }
    await pool.query(`delete from envelope where id = $1`, [envId]); // cascades children
    logActivity(id.email, "Permanently deleted document", r.title, envId);
    return { ok: true };
  });

  // Bulk purge: permanently delete Recycle Bin documents older than a chosen
  // age (by document age / created_at, matching the bulk-archive options).
  // Irreversible — removes files + all rows. Only ever touches deleted docs.
  const PURGE_DAYS = new Set([7, 30, 90, 180, 270, 365]);
  const binOlderThan = `deleted = true and created_at < now() - ($1 || ' days')::interval`;

  // How many Recycle Bin docs WOULD be permanently deleted (shown before confirming).
  app.get("/purge-preview", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const days = Number((req.query as { days?: string }).days);
    if (!PURGE_DAYS.has(days)) return reply.code(400).send({ error: "Invalid age." });
    const cnt = await pool.query(`select count(*)::int n from envelope where ${binOlderThan}`, [days]);
    return { days, count: cnt.rows[0].n };
  });

  app.post("/purge-bin", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const days = Number((req.body as { days?: number })?.days);
    if (!PURGE_DAYS.has(days)) return reply.code(400).send({ error: "Invalid age." });
    const victims = await pool.query(
      `select source_file, pdf_file, sealed_file from envelope where ${binOlderThan}`,
      [days],
    );
    for (const v of victims.rows) {
      for (const f of [v.source_file, v.pdf_file, v.sealed_file]) {
        if (!f) continue;
        const p = join(config.storageDir, f);
        try {
          if (existsSync(p)) await unlink(p);
        } catch {
          /* best effort */
        }
      }
    }
    const del = await pool.query(`delete from envelope where ${binOlderThan}`, [days]); // cascades children
    logActivity(
      id.email,
      "Permanently deleted documents",
      `${del.rowCount ?? 0} Recycle Bin document(s) older than ${days} day(s)`,
    );
    return { ok: true, purged: del.rowCount ?? 0 };
  });

  // Total disk used by stored document files (source / generated / sealed PDFs).
  app.get("/storage", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    let bytes = 0;
    let files = 0;
    try {
      for (const n of await readdir(config.storageDir)) {
        try {
          const s = await stat(join(config.storageDir, n));
          if (s.isFile()) {
            bytes += s.size;
            files++;
          }
        } catch {
          /* skip */
        }
      }
    } catch {
      /* dir missing */
    }
    const docs = await pool.query(`select count(*)::int n from envelope`);
    return { bytes, files, documents: docs.rows[0].n };
  });

  // Bulk archive: move documents older than a chosen age to the Archive tab.
  const ARCHIVE_DAYS = new Set([1, 7, 30, 60, 90, 183, 365, 1095, 1825, 3650]);
  const olderThan = `archived = false and deleted = false and created_at < now() - ($1 || ' days')::interval`;

  // How many (non-archived) documents WOULD be archived (shown before confirming).
  app.get("/archive-preview", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const days = Number((req.query as { days?: string }).days);
    if (!ARCHIVE_DAYS.has(days)) return reply.code(400).send({ error: "Invalid age." });
    const cnt = await pool.query(`select count(*)::int n from envelope where ${olderThan}`, [days]);
    return { days, count: cnt.rows[0].n };
  });

  app.post("/archive", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const days = Number((req.body as { days?: number })?.days);
    if (!ARCHIVE_DAYS.has(days)) return reply.code(400).send({ error: "Invalid age." });
    const upd = await pool.query(
      `update envelope set archived = true, archived_at = now() where ${olderThan}`,
      [days],
    );
    logActivity(id.email, "Archived documents", `${upd.rowCount ?? 0} document(s) older than ${days} day(s)`);
    return { ok: true, archived: upd.rowCount ?? 0 };
  });

  // Restore a single document from the Archive back to Documents.
  app.post("/:id/unarchive", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const r = await pool.query(
      `update envelope set archived = false, archived_at = null where id = $1 returning title`,
      [envId],
    );
    if (!r.rowCount) return reply.code(404).send({ error: "Not found" });
    logActivity(id.email, "Restored document", r.rows[0].title, envId);
    return { ok: true };
  });

  // Cancel a document (blocks further signing). Can't cancel a completed one.
  app.post("/:id/cancel", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const r = await pool.query(
      `update envelope set status = 'cancelled'
       where id = $1 and status not in ('completed', 'cancelled', 'declined', 'expired') returning title`,
      [envId],
    );
    if (!r.rowCount) return reply.code(409).send({ error: "This document can't be cancelled." });
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'cancelled', 'Cancelled')`,
      [envId, id.email],
    );
    logActivity(id.email, "Cancelled document", r.rows[0].title, envId);
    return { ok: true };
  });

  // Upload a copy that was printed and signed OFFLINE (wet ink), then returned.
  // Staff indicate WHICH signer(s) actually signed on this paper copy via the
  // `?signers=<id>,<id>` query (omit → every signer signed on it: the legacy
  // "fully signed offline" case). The system then:
  //   • marks those signers signed offline and REMOVES their fields, so their
  //     placeholder boxes no longer sit on top of the wet-ink signatures;
  //   • makes the uploaded copy the working document;
  //   • for any signer who did NOT sign on the copy, moves the document to
  //     'partially_completed' and emails them their link to e-sign ON the
  //     uploaded copy — the document only COMPLETES once everyone (offline or
  //     electronic) has signed;
  //   • if no one is left, seals & completes now (burning any earlier-e-signed
  //     values onto the copy + certificate; a pure-paper copy is sealed as-is).
  app.post("/:id/upload-signed", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(
      `select id, title, status, created_by, doc_type, company, quote_data, callback_url, offline_record
       from envelope where id = $1`,
      [envId],
    );
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const e = env.rows[0];
    if (e.offline_record) {
      return reply
        .code(409)
        .send({ error: "This document was created from a customer-signed copy. Use Sign as Axus to complete it." });
    }
    if (e.status === "completed") {
      return reply.code(409).send({ error: "This document is already completed." });
    }
    if (e.status === "cancelled" || e.status === "declined") {
      return reply.code(409).send({ error: `This document has been ${e.status} and can't be completed.` });
    }

    // Signers only (copy-only viewers never sign), excluding anyone who declined.
    const signersQ = await pool.query(
      `select id, name, email, role, status, sign_token from recipient
       where envelope_id = $1 and role <> 'viewer' and status <> 'declined' order by sign_order`,
      [envId],
    );
    const signers = signersQ.rows;
    if (!signers.length) {
      return reply.code(400).send({ error: "This document has no signers to complete." });
    }

    // Which signers signed on THIS copy. Absent param = all of them (legacy).
    const rawSel = (req.query as { signers?: string }).signers;
    const selectedIds =
      rawSel === undefined
        ? new Set<string>(signers.map((s) => s.id))
        : new Set<string>(rawSel.split(",").map((s) => s.trim()).filter(Boolean));
    const manualSigners = signers.filter((s) => selectedIds.has(s.id));
    if (!manualSigners.length) {
      return reply.code(400).send({ error: "Select at least one person who signed on this copy." });
    }
    // Signers who did NOT sign on the copy and haven't already e-signed.
    const remaining = signers.filter((s) => !selectedIds.has(s.id) && s.status !== "signed");

    const file = await req.file();
    if (!file) return reply.code(400).send({ error: "No file uploaded" });
    const ext = (file.filename.split(".").pop() ?? "").toLowerCase();
    if (ext !== "pdf") {
      // Drain the stream so the request completes cleanly, then reject.
      file.file.resume();
      return reply.code(415).send({ error: "Please upload a PDF of the signed document." });
    }
    const stored = `${envId}-signed.pdf`;
    await pipeline(file.file, createWriteStream(join(config.storageDir, stored)));
    const bytes = await readFile(join(config.storageDir, stored));

    // Mark the offline signers signed, and REMOVE their fields so their
    // placeholder boxes no longer overlay the wet-ink signatures on the copy.
    const manualIds = manualSigners.map((s) => s.id);
    await pool.query(
      `update recipient set status = 'signed', signed_at = coalesce(signed_at, now())
       where id = any($1::uuid[])`,
      [manualIds],
    );
    await pool.query(`delete from field where recipient_id = any($1::uuid[])`, [manualIds]);
    for (const s of manualSigners) {
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'signed', $3)`,
        [envId, s.email, `${s.name} — signed offline (paper copy uploaded)`],
      );
    }

    // --- Some parties still need to sign electronically ------------------------
    if (remaining.length) {
      // The uploaded (wet-ink) copy becomes the document everyone now signs on.
      await pool.query(
        `update envelope set pdf_file = $1, status = 'partially_completed',
           sent_at = coalesce(sent_at, now()) where id = $2`,
        [stored, envId],
      );
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'uploaded', $3)`,
        [
          envId,
          id.email,
          `Offline-signed copy uploaded (${manualSigners.map((s) => s.name).join(", ")}); awaiting ${remaining
            .map((s) => s.name)
            .join(", ")}`,
        ],
      );
      // Email each remaining signer their link to e-sign ON the uploaded copy.
      let invited = 0;
      for (const r of remaining) {
        let token = r.sign_token as string | null;
        if (!token) {
          token = randomBytes(24).toString("base64url");
          await pool.query(`update recipient set sign_token = $1 where id = $2`, [token, r.id]);
        }
        await pool.query(`update recipient set status = 'sent' where id = $1 and status <> 'signed'`, [
          r.id,
        ]);
        const res = await sendSigningInvite({
          to: r.email,
          recipientName: r.name,
          senderName: id.name,
          title: e.title,
          url: `${config.publicBaseUrl}/sign/${token}`,
          envelopeId: envId,
          recipientId: r.id,
        });
        if (res.success) invited++;
      }
      logActivity(id.email, "Uploaded offline-signed copy (awaiting e-signature)", e.title, envId);
      return {
        ok: true,
        completed: false,
        awaiting: remaining.map((r) => ({ name: r.name, email: r.email })),
        invited,
      };
    }

    // --- Everyone has signed → seal & complete --------------------------------
    const fieldsQ = await pool.query(
      `select type, page, x, y, w, h, value from field where envelope_id = $1`,
      [envId],
    );
    const hasValues = fieldsQ.rows.some((f) => f.value != null && f.value !== "");
    const recsQ = await pool.query(
      `select id, name, email, role, ip,
              to_char(signed_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS "UTC"') as signed_at
       from recipient where envelope_id = $1 order by sign_order`,
      [envId],
    );

    // Pure paper (no earlier e-signature to composite): the uploaded copy IS the
    // final sealed copy, byte-for-byte, so its SHA-256 matches the wet-ink
    // artifact. Anything with e-signed values gets composited + a certificate.
    let sealedName: string;
    let sha256: string;
    let attachmentBytes: Buffer;
    if (!hasValues) {
      sealedName = stored;
      sha256 = createHash("sha256").update(bytes).digest("hex");
      attachmentBytes = bytes;
    } else {
      const manualEmails = new Set(manualSigners.map((s) => (s.email as string).toLowerCase()));
      const sealed = await sealPdf(
        join(config.storageDir, stored),
        fieldsQ.rows as SealField[],
        recsQ.rows.filter((r) => r.role !== "viewer") as SealRecipient[],
        { title: e.title, envelopeId: envId, manualSignerEmails: manualEmails },
        true,
      );
      sealedName = `${envId}-sealed.pdf`;
      await writeFile(join(config.storageDir, sealedName), sealed.bytes);
      sha256 = sealed.sha256;
      attachmentBytes = Buffer.from(sealed.bytes);
    }

    await pool.query(
      `update envelope set status = 'completed', completed_at = now(), sealed_file = $1, sha256 = $2 where id = $3`,
      [sealedName, sha256, envId],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'completed', $3)`,
      [envId, id.email, `Completed from offline-signed copy. SHA-256 ${sha256}`],
    );
    logActivity(id.email, "Completed document (offline-signed copy)", e.title, envId);

    // Email every participant (signers + copy-only viewers) the finished PDF.
    const attachment = { filename: `${envelopeDocName(e, { signed: true })}.pdf`, content: attachmentBytes };
    for (const r of recsQ.rows) {
      await sendCompleted({
        to: r.email,
        recipientName: r.name,
        title: e.title,
        attachment,
        envelopeId: envId,
        recipientId: r.id,
      });
    }
    const notifyTo = config.mail.notifyTo;
    if (notifyTo && !recsQ.rows.some((r) => (r.email as string).toLowerCase() === notifyTo.toLowerCase())) {
      await sendCompleted({ to: notifyTo, recipientName: "Axus Team", title: e.title, attachment, envelopeId: envId });
    }

    // On Call-originated quote: notify On Call so it shows under Invoices, same as
    // an e-signed completion. Fire-and-forget (the helper never throws).
    if (isOnCallQuote(e)) {
      void notifyOnCallQuoteCompleted(
        e,
        attachmentBytes,
        sha256,
        recsQ.rows.filter((r) => r.role !== "viewer") as {
          name: string;
          email: string;
          signed_at?: string | null;
        }[],
      );
    }
    // Any envelope with a callback_url (e.g. a Subcontractor Agreement) gets a
    // completion POST to that URL. Fire-and-forget; the helper never throws.
    if (e.callback_url) {
      void notifyEnvelopeCallback(
        e,
        sha256,
        recsQ.rows.filter((r) => r.role !== "viewer") as {
          name: string;
          email: string;
          signed_at?: string | null;
        }[],
      );
    }
    return { ok: true, completed: true };
  });

  // Resend the signing link to everyone whose turn it is to sign. Skips signers
  // who already signed/declined AND — for a sequential document — anyone still
  // 'pending' (waiting their turn), so only the next signer is re-emailed.
  app.post("/:id/resend", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const envq = await pool.query(`select title, status from envelope where id = $1`, [envId]);
    if (!envq.rowCount) return reply.code(404).send({ error: "Not found" });
    const env = envq.rows[0];
    if (env.status !== "sent" && env.status !== "partially_completed") {
      return reply.code(409).send({ error: "Only documents out for signature can be resent." });
    }
    const recs = await pool.query(
      `select id, name, email, sign_token, status from recipient where envelope_id = $1 order by sign_order`,
      [envId],
    );
    let sent = 0;
    for (const r of recs.rows) {
      if (!r.sign_token || r.status === "signed" || r.status === "declined" || r.status === "pending")
        continue;
      const res = await sendSigningInvite({
        to: r.email,
        recipientName: r.name,
        senderName: id.name,
        title: env.title,
        url: `${config.publicBaseUrl}/sign/${r.sign_token}`,
        envelopeId: envId,
        recipientId: r.id,
      });
      if (res.success) sent++;
    }
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'reminded', $3)`,
      [envId, id.email, `Resent signing link to ${sent} recipient(s)`],
    );
    logActivity(id.email, "Resent signing link", `${env.title} → ${sent} recipient(s)`, envId);
    return { ok: true, sent };
  });

  // Fetch one envelope with its recipients + fields + events.
  app.get("/:id", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(`select * from envelope where id = $1`, [envId]);
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const recipients = await pool.query(
      // Left-join each recipient's most recent send attempt so the UI can show a
      // per-recipient delivery indicator (accepted by the mail server / failed).
      `select r.id, r.envelope_id, r.name, r.email, r.role, r.sign_order, r.status,
              r.signed_at, r.decline_reason,
              el.success  as last_send_ok,
              el.error    as last_send_error,
              el.smtp_response as last_send_response,
              el.at       as last_send_at
       from recipient r
       left join lateral (
         select success, error, smtp_response, at
         from email_log
         where recipient_id = r.id
         order by at desc
         limit 1
       ) el on true
       where r.envelope_id = $1 order by r.sign_order`,
      [envId],
    );
    const fields = await pool.query(`select * from field where envelope_id = $1`, [envId]);
    const events = await pool.query(
      `select actor, type, detail, ip, at from event where envelope_id = $1 order by at`,
      [envId],
    );
    const emailLog = await pool.query(
      `select recipient_id, to_email, kind, success, message_id, smtp_response, error, at
       from email_log where envelope_id = $1 order by at`,
      [envId],
    );
    return {
      envelope: env.rows[0],
      recipients: recipients.rows,
      fields: fields.rows,
      events: events.rows,
      emailLog: emailLog.rows,
    };
  });

  // Upload the source document (PDF now; Word→PDF conversion via Gotenberg in Wk3).
  app.post("/:id/document", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(`select id, status, pdf_file from envelope where id = $1`, [envId]);
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    // Replacing an existing document is only allowed before it's sent: once
    // signers have it, the signed content must not change underneath them.
    const replacing = !!env.rows[0].pdf_file;
    if (replacing && env.rows[0].status !== "draft") {
      return reply.code(409).send({ error: "The document can only be replaced while it's a draft." });
    }

    const file = await req.file();
    if (!file) return reply.code(400).send({ error: "No file uploaded" });

    const ext = (file.filename.split(".").pop() ?? "bin").toLowerCase();
    const stored = `${envId}-source.${ext}`;
    await pipeline(file.file, createWriteStream(join(config.storageDir, stored)));

    // PDFs are signable as-is; Word/other are converted to PDF via Gotenberg.
    let pdfFile: string | null = null;
    if (ext === "pdf") {
      pdfFile = stored;
    } else {
      pdfFile = await convertToPdf(join(config.storageDir, stored), file.filename, envId);
    }

    // A failed conversion on REPLACE keeps the current document as-is.
    if (replacing && !pdfFile) {
      return reply
        .code(422)
        .send({ error: "Could not convert this file to PDF, so the current document was kept. Please upload a PDF or .docx." });
    }

    // On replace, keep placed fields (same template ⇒ same spots) but drop any
    // that sit on pages the new document no longer has.
    let removedFields = 0;
    if (replacing && pdfFile) {
      try {
        const pages = (await PDFDocument.load(await readFile(join(config.storageDir, pdfFile)), {
          ignoreEncryption: true,
        })).getPageCount();
        const del = await pool.query(`delete from field where envelope_id = $1 and page > $2`, [envId, pages]);
        removedFields = del.rowCount ?? 0;
      } catch {
        /* unreadable page count: leave fields alone */
      }
    }

    // Use the uploaded file's name (sans extension) as the document title —
    // SOW/MSA/etc. no longer ask for a title up front.
    const docTitle = file.filename.replace(/\.[^.]+$/, "").trim().slice(0, 200) || "Untitled document";
    await pool.query(`update envelope set source_file = $1, pdf_file = $2, title = $3 where id = $4`, [
      stored,
      pdfFile,
      docTitle,
      envId,
    ]);
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, $3, $4)`,
      [envId, id.email, replacing ? "document_replaced" : "document_uploaded", file.filename],
    );
    // The uploaded file's name is now the document's real name — keep the
    // activity log in sync so its creation entry shows the same name.
    renameActivity(envId, docTitle);
    if (!pdfFile) {
      return reply
        .code(422)
        .send({ error: "Could not convert this file to PDF. Please upload a PDF or .docx." });
    }
    return { ok: true, file: stored, pdf: pdfFile, replaced: replacing, removedFields };
  });

  // Attach a stored template as this envelope's document, based on its doc_type.
  // Only certain types have a template (BAA today; Quotes are generated separately).
  // Falls back gracefully — returns { applied:false } if no template exists yet, so
  // the caller can let the user upload a document manually instead.
  app.post("/:id/apply-template", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(
      `select id, doc_type, company, doc_number, pdf_file from envelope where id = $1`,
      [envId],
    );
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const row = env.rows[0];
    if (row.pdf_file) return { ok: true, applied: false, reason: "already has a document" };

    const type = (row.doc_type ?? "").toUpperCase();

    // Certificate of Completion is GENERATED on the fly (no stored file), baked
    // with the company + today's date, and carries its own signer-field layout.
    if (type === "CERTIFICATE OF COMPLETION") {
      const { bytes, layout } = await generateCocPdf({
        company: row.company ?? undefined,
        dateLong: etTodayLong(),
        docNumber: row.doc_number ?? undefined,
      });
      const stored = `${envId}-source.pdf`;
      await writeFile(join(config.storageDir, stored), bytes);
      await pool.query(
        `update envelope set source_file = $1, pdf_file = $2, field_layout = $3 where id = $4`,
        [stored, stored, JSON.stringify(layout), envId],
      );
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'document_uploaded', $3)`,
        [envId, id.email, "Certificate of Completion template applied"],
      );
      return { ok: true, applied: true, pdf: stored };
    }

    // SLA (After Hours On Call) is likewise GENERATED on the fly, baked with the
    // company + today's date, and carries its own two-signer field layout.
    if (type === "SLA") {
      const { bytes, layout } = await generateSlaPdf({
        company: row.company ?? undefined,
        dateLong: etTodayLong(),
      });
      const stored = `${envId}-source.pdf`;
      await writeFile(join(config.storageDir, stored), bytes);
      await pool.query(
        `update envelope set source_file = $1, pdf_file = $2, field_layout = $3 where id = $4`,
        [stored, stored, JSON.stringify(layout), envId],
      );
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'document_uploaded', $3)`,
        [envId, id.email, "SLA template applied"],
      );
      return { ok: true, applied: true, pdf: stored };
    }

    // BAA (HIPAA/HITECH) is GENERATED on the fly, baked with the Covered Entity +
    // today's date + Florida governing law, on the Axus letterhead, with its own
    // two-signer field layout (like the SLA / Certificate of Completion).
    if (type === "BAA") {
      const { bytes, layout } = await generateBaaPdf({
        company: row.company ?? undefined,
        dateLong: etTodayLong(),
      });
      const stored = `${envId}-source.pdf`;
      await writeFile(join(config.storageDir, stored), bytes);
      await pool.query(
        `update envelope set source_file = $1, pdf_file = $2, field_layout = $3 where id = $4`,
        [stored, stored, JSON.stringify(layout), envId],
      );
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'document_uploaded', $3)`,
        [envId, id.email, "BAA template applied"],
      );
      return { ok: true, applied: true, pdf: stored };
    }

    // Stored-template path (PDF, or .docx converted via Gotenberg). No types use it
    // today — BAA/SLA/COC/Quote are all generated — but kept for future templates.
    const TEMPLATE_FILES: Record<string, string> = {};
    const base = TEMPLATE_FILES[type];
    if (!base) return { ok: true, applied: false, reason: "no template for this type" };

    let tmplPath: string | null = null;
    let tmplName = base;
    for (const c of [base, base.replace(/\.pdf$/i, ".docx")]) {
      const p = join(process.cwd(), "templates", c);
      if (existsSync(p)) {
        tmplPath = p;
        tmplName = c;
        break;
      }
    }
    if (!tmplPath) return { ok: true, applied: false, reason: "template file not found" };

    const ext = (tmplName.split(".").pop() ?? "pdf").toLowerCase();
    const stored = `${envId}-source.${ext}`;
    await writeFile(join(config.storageDir, stored), await readFile(tmplPath));
    const pdfFile =
      ext === "pdf" ? stored : await convertToPdf(join(config.storageDir, stored), tmplName, envId);
    if (!pdfFile) return reply.code(422).send({ error: "Could not prepare the template PDF." });

    await pool.query(`update envelope set source_file = $1, pdf_file = $2 where id = $3`, [
      stored,
      pdfFile,
      envId,
    ]);
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'document_uploaded', $3)`,
      [envId, id.email, `${(row.doc_type ?? "").toUpperCase()} template applied`],
    );
    return { ok: true, applied: true, pdf: pdfFile };
  });

  // Preview a template baked with today's date + a company, WITHOUT creating an
  // envelope — feeds the deferred "new BAA" editor so nothing persists until Save.
  app.get("/template-preview", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const q = req.query as { type?: string; company?: string; doc_number?: string };
    const type = (q.type ?? "").toUpperCase();
    if (type === "CERTIFICATE OF COMPLETION") {
      const { bytes } = await generateCocPdf({ company: q.company, dateLong: etTodayLong(), docNumber: q.doc_number });
      reply.header("Content-Type", "application/pdf");
      return reply.send(Buffer.from(bytes));
    }
    if (type === "SLA") {
      const { bytes } = await generateSlaPdf({ company: q.company, dateLong: etTodayLong() });
      reply.header("Content-Type", "application/pdf");
      return reply.send(Buffer.from(bytes));
    }
    if (type === "BAA") {
      const { bytes } = await generateBaaPdf({ company: q.company, dateLong: etTodayLong() });
      reply.header("Content-Type", "application/pdf");
      return reply.send(Buffer.from(bytes));
    }
    const TEMPLATE_FILES: Record<string, string> = {};
    const base = TEMPLATE_FILES[type];
    if (!base) return reply.code(404).send({ error: "No template for this type" });
    const p = join(process.cwd(), "templates", base);
    if (!existsSync(p)) return reply.code(404).send({ error: "Template file not found" });
    const bytes: Uint8Array = await readFile(p);
    reply.header("Content-Type", "application/pdf");
    return reply.send(Buffer.from(bytes));
  });

  // Stream the signing PDF (staff editor; a tokenized signer route comes later).
  app.get("/:id/document", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(
      `select pdf_file, source_file, sealed_file, status, doc_type, title, company, quote_data
       from envelope where id = $1`,
      [envId],
    );
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const row = env.rows[0];
    // The in-app Axus signing overlay (`?working=1`) places fields on, and the
    // seal then composites onto, the document AS IT CURRENTLY STANDS — so for a
    // completed envelope that is its SEALED copy (e.g. an uploaded client-signed
    // scan), never the stale original `pdf_file`. Basing on pdf_file here would
    // discard whatever is already on the signed copy. Same bytes for both ⇒
    // placed-field coordinates map correctly. (`working` is accepted for
    // backwards-compat but no longer changes the selection.)
    const fileName: string | null =
      row.status === "completed" && row.sealed_file
        ? row.sealed_file
        : (row.pdf_file ?? row.source_file);
    if (!fileName) return reply.code(404).send({ error: "No document uploaded" });
    const full = join(config.storageDir, fileName);
    if (!existsSync(full)) return reply.code(404).send({ error: "File missing on disk" });
    const ext = fileName.split(".").pop()?.toLowerCase() || "pdf";
    const dlName = `${envelopeDocName(row)}.${ext}`;
    reply.header(
      "Content-Type",
      fileName.endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
    );
    reply.header("Content-Disposition", `attachment; filename="${dlName}"`);
    return reply.send(createReadStream(full));
  });

  // Replace the recipient list (client supplies stable UUIDs so fields can
  // reference them immediately). Removing a recipient cascades their fields.
  app.put("/:id/recipients", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as {
      recipients?: {
        id?: string;
        name: string;
        email: string;
        role?: string;
        sign_order?: number;
      }[];
    };
    const recips = body.recipients ?? [];
    const client = await pool.connect();
    try {
      await client.query("begin");
      // Only manage SIGNER rows here — copy-only viewers (role 'viewer') are
      // maintained separately via PUT /:id/cc and must survive a signer save.
      const ids = recips.map((r) => r.id).filter(Boolean) as string[];
      if (ids.length) {
        await client.query(
          `delete from recipient where envelope_id = $1 and role <> 'viewer' and not (id = any($2::uuid[]))`,
          [envId, ids],
        );
      } else {
        await client.query(`delete from recipient where envelope_id = $1 and role <> 'viewer'`, [envId]);
      }
      for (const [i, r] of recips.entries()) {
        await client.query(
          `insert into recipient (id, envelope_id, name, email, role, sign_order)
           values (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6)
           on conflict (id) do update
             set name = excluded.name, email = excluded.email,
                 role = excluded.role, sign_order = excluded.sign_order`,
          [r.id ?? null, envId, r.name, r.email, r.role ?? "signer", r.sign_order ?? i + 1],
        );
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
    const { rows } = await pool.query(
      `select id, envelope_id, name, email, role, sign_order, status
       from recipient where envelope_id = $1 order by sign_order`,
      [envId],
    );
    return { recipients: rows };
  });

  // Replace all fields for the envelope (the editor owns the full set).
  app.put("/:id/fields", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as {
      fields?: {
        recipient_id?: string | null;
        type: string;
        page: number;
        x: number;
        y: number;
        w: number;
        h: number;
        value?: string | null;
        required?: boolean;
      }[];
    };
    const fields = body.fields ?? [];
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from field where envelope_id = $1`, [envId]);
      for (const f of fields) {
        await client.query(
          `insert into field (envelope_id, recipient_id, type, page, x, y, w, h, value, required)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            envId,
            f.recipient_id ?? null,
            f.type,
            f.page,
            f.x,
            f.y,
            f.w,
            f.h,
            f.value ?? null,
            f.required ?? true,
          ],
        );
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    } finally {
      client.release();
    }
    return { ok: true };
  });

  // Send the envelope: token each recipient, email their signing link, lock it.
  app.post("/:id/send", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const envq = await pool.query(`select * from envelope where id = $1`, [envId]);
    if (!envq.rowCount) return reply.code(404).send({ error: "Not found" });
    const env = envq.rows[0];
    if (!env.pdf_file) return reply.code(400).send({ error: "Upload a document first." });
    if (env.status !== "draft")
      return reply.code(409).send({ error: "This document has already been sent." });
    // A Certificate of Completion must carry its Document Number before it goes out.
    if ((env.doc_type ?? "").toUpperCase() === "CERTIFICATE OF COMPLETION" && !(env.doc_number ?? "").trim()) {
      return reply
        .code(400)
        .send({ error: "Enter the Document Number before sending this Certificate of Completion." });
    }

    const recips = await pool.query(
      `select * from recipient where envelope_id = $1 order by sign_order`,
      [envId],
    );
    // Signers get a signing link; copy-only viewers (role 'viewer') just receive
    // the finished PDF when the document completes — they never sign.
    const signers = recips.rows.filter((r) => r.role !== "viewer");
    const viewers = recips.rows.filter((r) => r.role === "viewer");
    if (!signers.length) return reply.code(400).send({ error: "Add at least one signer." });

    const fieldCounts = await pool.query(
      `select recipient_id, count(*)::int n from field where envelope_id = $1 group by recipient_id`,
      [envId],
    );
    const withFields = new Set(
      fieldCounts.rows.filter((r) => r.recipient_id).map((r) => r.recipient_id),
    );
    const missing = recips.rows.filter((r) => r.role === "signer" && !withFields.has(r.id));
    if (missing.length) {
      return reply
        .code(400)
        .send({ error: `Add at least one field for: ${missing.map((m) => m.name).join(", ")}` });
    }

    const results: { email: string; sent: boolean }[] = [];
    const tokens = new Map<string, string>();
    for (const r of signers) tokens.set(r.id, randomBytes(24).toString("base64url"));

    const invite = (r: { id: string; name: string; email: string }) =>
      sendSigningInvite({
        to: r.email,
        recipientName: r.name,
        senderName: id.name,
        title: env.title,
        url: `${config.publicBaseUrl}/sign/${tokens.get(r.id)}`,
        envelopeId: envId,
        recipientId: r.id,
      });

    if (env.sequential) {
      // Only the first signer is emailed now; the rest advance as each signs.
      const firstId = signers[0].id;
      for (const r of signers) {
        await pool.query(`update recipient set sign_token = $1, status = $2 where id = $3`, [
          tokens.get(r.id),
          r.id === firstId ? "sent" : "pending",
          r.id,
        ]);
      }
      results.push({ email: signers[0].email, sent: (await invite(signers[0])).success });
    } else {
      for (const r of signers) {
        await pool.query(`update recipient set sign_token = $1, status = 'sent' where id = $2`, [
          tokens.get(r.id),
          r.id,
        ]);
        results.push({ email: r.email, sent: (await invite(r)).success });
      }
    }
    // Mark copy-only viewers as such (no signing link) so they're excluded from
    // signing/completion logic and reminders.
    if (viewers.length) {
      await pool.query(
        `update recipient set status = 'viewer', sign_token = null where envelope_id = $1 and role = 'viewer'`,
        [envId],
      );
    }
    await pool.query(`update envelope set status = 'sent', sent_at = now() where id = $1`, [envId]);
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'sent', $3)`,
      [envId, id.email, `Sent to ${signers.length} signer(s)${viewers.length ? ` · ${viewers.length} copy recipient(s)` : ""}`],
    );
    logActivity(id.email, "Sent for signature", `${env.title} → ${signers.length} signer(s)`, envId);
    return { ok: true, results };
  });

  // Counter-sign AS AXUS, in-app, AFTER a document has been sent. The Axus-side
  // signatory (acarr / jkahajas / info, or any staff) signs the "Axus Technologies"
  // block from inside the console instead of waiting for an emailed link. This
  // ensures that block exists — creating it from the template's stored field_layout
  // if the sender didn't pre-add an Axus signer — attributes it to the logged-in
  // staff member, and returns their per-recipient /sign URL to open. The signature
  // itself is captured by the normal /sign/:token flow (consent + seal reused).
  const AXUS_SIGNER_EMAILS = new Set([
    "acarr@axustechnologies.com",
    "jkahajas@axustechnologies.com",
    "info@axustechnologies.com",
  ]);
  app.post("/:id/axus-sign", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const env = await pool.query(
      `select id, title, status, doc_type, field_layout, pdf_file from envelope where id = $1`,
      [envId],
    );
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const e = env.rows[0];
    if (e.status !== "sent" && e.status !== "partially_completed") {
      return reply
        .code(409)
        .send({ error: "Only a document that's out for signature can be counter-signed in app." });
    }
    if (!e.pdf_file) return reply.code(400).send({ error: "This document has no PDF to sign." });

    const recs = await pool.query(
      `select id, name, email, role, status, sign_order, sign_token from recipient
       where envelope_id = $1 and role <> 'viewer' order by sign_order`,
      [envId],
    );
    const isAxus = (r: { email?: string; name?: string }) =>
      AXUS_SIGNER_EMAILS.has((r.email ?? "").toLowerCase()) || /axus/i.test(r.name ?? "");
    let axus = recs.rows.find(isAxus) as
      | { id: string; status: string; sign_token: string | null }
      | undefined;

    if (axus && axus.status === "signed") {
      return reply.code(409).send({ error: "The Axus signature is already on this document." });
    }

    if (!axus) {
      // No Axus signer slot yet — create one from the template's Axus field layout
      // (BAA / SLA / Certificate of Completion carry a two-signer layout; slot with
      // role matching "Axus"). Uploaded docs with no such layout can't be handled.
      let layout: { role?: string; fields?: { type: string; page: number; x: number; y: number; w: number; h: number }[] }[] = [];
      try {
        layout = Array.isArray(e.field_layout) ? e.field_layout : JSON.parse(e.field_layout ?? "[]");
      } catch {
        layout = [];
      }
      const slot = layout.find((s) => /axus/i.test(s?.role ?? ""));
      if (!slot?.fields?.length) {
        return reply.code(400).send({
          error:
            "This document has no Axus signature block. Add an Axus signer in the editor before it's sent, then use this.",
        });
      }
      const nextOrder = recs.rows.reduce((m, r) => Math.max(m, Number(r.sign_order) || 0), 0) + 1;
      const token = randomBytes(24).toString("base64url");
      const ins = await pool.query(
        `insert into recipient (envelope_id, name, email, role, sign_order, status, sign_token)
         values ($1, $2, $3, 'signer', $4, 'sent', $5) returning id`,
        [envId, id.name, id.email, nextOrder, token],
      );
      const rid = ins.rows[0].id as string;
      for (const f of slot.fields) {
        await pool.query(
          `insert into field (envelope_id, recipient_id, type, page, x, y, w, h, required)
           values ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
          [envId, rid, f.type, f.page, f.x, f.y, f.w, f.h],
        );
      }
      await pool.query(
        `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'created', $3)`,
        [envId, id.email, `Axus counter-signer added in app (${id.name})`],
      );
      axus = { id: rid, status: "sent", sign_token: token };
    } else {
      // Existing Axus slot: attribute it to the person actually signing now and
      // ensure it has a signing token (advance a 'pending' sequential slot to 'sent').
      const token = (axus.sign_token as string | null) ?? randomBytes(24).toString("base64url");
      await pool.query(
        `update recipient set name = $1, email = $2, sign_token = $3,
           status = case when status = 'pending' then 'sent' else status end
         where id = $4`,
        [id.name, id.email, token, axus.id],
      );
      axus.sign_token = token;
    }

    logActivity(id.email, "Counter-signing as Axus (in app)", e.title, envId);
    return { ok: true, url: `${config.publicBaseUrl}/sign/${axus.sign_token}` };
  });

  // Sign AS AXUS, in-app, on ANY document — including one already completed or a
  // customer copy uploaded without an Axus signature block. The logged-in staff
  // member places their signature (and optional date) directly on the page and
  // draws it here; we attribute it to them, composite it onto the working PDF,
  // re-seal (certificate marks it "signed in app by Axus staff"), mark the
  // document completed, and email the finished copy to the Axus team + the signer
  // only (the other parties are NOT auto-emailed — use "Send a copy" for that).
  // Unlike /axus-sign this needs no pre-existing Axus field layout and works at
  // any status except a cancelled/declined (voided) document.
  app.post("/:id/axus-selfsign", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as {
      consent?: boolean;
      fields?: { type: string; page: number; x: number; y: number; w: number; h: number; value?: string }[];
    };
    if (!body.consent) {
      return reply.code(400).send({ error: "You must consent to sign electronically." });
    }
    const placed = (body.fields ?? []).filter(
      (f) => f && typeof f.page === "number" && f.page >= 1 && f.type,
    );
    // Must carry at least one actually-drawn/typed signature (a PNG data-URL).
    if (!placed.some((f) => f.type === "signature" && (f.value ?? "").startsWith("data:image"))) {
      return reply.code(400).send({ error: "Add and sign a Signature field before completing." });
    }

    const env = await pool.query(
      `select id, title, status, pdf_file, source_file, sealed_file, doc_type, company, quote_data, callback_url,
              offline_record
       from envelope where id = $1`,
      [envId],
    );
    if (!env.rowCount) return reply.code(404).send({ error: "Not found" });
    const e = env.rows[0];
    if (e.status === "cancelled" || e.status === "declined") {
      return reply.code(409).send({ error: `This document has been ${e.status} and can't be signed.` });
    }
    // Composite Axus's signature onto the document AS IT CURRENTLY STANDS: for a
    // completed envelope that is its SEALED copy (e.g. the uploaded client-signed
    // scan), NOT the stale original `pdf_file` — basing on pdf_file would discard
    // whatever is already on the signed copy. This matches the base the placement
    // overlay renders (GET /:id/document), so placed coordinates line up.
    const base = ((e.status === "completed" && e.sealed_file)
      ? e.sealed_file
      : (e.pdf_file ?? e.source_file)) as string | null;
    if (!base) return reply.code(400).send({ error: "This document has no PDF to sign." });
    if (!existsSync(join(config.storageDir, base))) {
      return reply.code(404).send({ error: "Document file is missing on disk." });
    }

    const ip = req.ip;
    const ua = (req.headers["user-agent"] as string) ?? "";
    const today = etTodayLong();

    // Create an Axus signer attributed to the logged-in staff member, marked
    // signed now (consented in-app). A fresh slot each time keeps a clean record
    // of exactly who applied this signature and when.
    const nextOrder =
      (
        await pool.query(
          `select coalesce(max(sign_order), 0) + 1 as n from recipient where envelope_id = $1`,
          [envId],
        )
      ).rows[0].n;
    const rid = (
      await pool.query(
        `insert into recipient (envelope_id, name, email, role, sign_order, status, consent_at, signed_at, ip, user_agent)
         values ($1, $2, $3, 'signer', $4, 'signed', now(), now(), $5, $6) returning id`,
        [envId, id.name, id.email, nextOrder, ip, ua],
      )
    ).rows[0].id as string;

    // Insert the placed field(s), each with its own filled value (signature/
    // initials = PNG data-URL, text/name/title = typed string, checkbox = "true").
    // A date left blank defaults to today (ET).
    for (const f of placed) {
      const value =
        f.type === "date" ? ((f.value ?? "").trim() || today) : (f.value ?? null);
      await pool.query(
        `insert into field (envelope_id, recipient_id, type, page, x, y, w, h, value, required)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true)`,
        [envId, rid, f.type, f.page, f.x, f.y, f.w, f.h, value],
      );
    }

    await pool.query(
      `insert into event (envelope_id, actor, type, detail, ip) values ($1, $2, 'consented', $3, $4)`,
      [envId, id.email, "Consented to sign electronically (in app)", ip],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail, ip) values ($1, $2, 'signed', $3, $4)`,
      [envId, id.email, `${id.name} — signed as Axus in app`, ip],
    );

    // Re-seal from the working PDF with the FULL current field set (existing
    // signatures + the new Axus block). Signers who are signed but never
    // consented electronically signed offline; the new staff slot signed in app.
    const fieldsQ = await pool.query(
      `select type, page, x, y, w, h, value from field where envelope_id = $1`,
      [envId],
    );
    const recsQ = await pool.query(
      `select id, name, email, role, status, ip, consent_at,
              to_char(signed_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS "UTC"') as signed_at
       from recipient where envelope_id = $1 order by sign_order`,
      [envId],
    );
    // Certificate lists only parties who actually signed (a pending external
    // signer who never signed is not attributed one). Offline = signed on paper
    // (status 'signed' with no electronic consent); the new staff slot is in-app.
    const signed = recsQ.rows.filter((r) => r.role !== "viewer" && r.status === "signed");
    const manualSignerEmails = new Set(
      signed
        .filter((r) => !r.consent_at && (r.email as string).toLowerCase() !== id.email.toLowerCase())
        .map((r) => (r.email as string).toLowerCase()),
    );
    const inAppSignerEmails = new Set([id.email.toLowerCase()]);

    const { bytes, sha256 } = await sealPdf(
      join(config.storageDir, base),
      fieldsQ.rows as SealField[],
      signed as SealRecipient[],
      { title: e.title, envelopeId: envId, manualSignerEmails, inAppSignerEmails },
      true,
    );
    const sealedName = `${envId}-sealed.pdf`;
    await writeFile(join(config.storageDir, sealedName), bytes);
    await pool.query(
      `update envelope set status = 'completed', completed_at = now(), sealed_file = $1, sha256 = $2 where id = $3`,
      [sealedName, sha256, envId],
    );
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'completed', $3)`,
      [envId, id.email, `Axus-signed in app by ${id.name}. SHA-256 ${sha256}`],
    );
    logActivity(id.email, "Signed as Axus (in app)", e.title, envId);

    // A record created from a customer-signed copy exchanged outside eSign:
    // nobody is notified.
    if (e.offline_record) return { ok: true, completed: true, sha256, emailed: false };

    // Notify the Axus team inbox (info@) + the staff member who signed — only.
    // The other parties are intentionally NOT emailed; staff send the countersigned
    // copy deliberately via "Send a copy".
    const attachment = { filename: `${envelopeDocName(e, { signed: true })}.pdf`, content: Buffer.from(bytes) };
    const notified = new Set<string>();
    for (const to of [config.mail.notifyTo, id.email]) {
      const key = (to ?? "").toLowerCase();
      if (!key || notified.has(key)) continue;
      notified.add(key);
      await sendCompleted({
        to,
        recipientName: key === id.email.toLowerCase() ? id.name : "Axus Team",
        title: e.title,
        attachment,
        envelopeId: envId,
      });
    }

    return { ok: true, completed: true, sha256 };
  });

  // Email a plain PDF copy of the document to one or more people who are NOT
  // signers (they just need a copy). Works at any status: sends the sealed copy
  // once completed, otherwise the current working PDF.
  const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  app.post("/:id/send-copy", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { emails?: string[] | string; note?: string };
    const raw = Array.isArray(body.emails) ? body.emails.join(",") : (body.emails ?? "");
    const tokens = raw.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
    const valid = Array.from(new Set(tokens.filter((e) => EMAIL_RE.test(e)).map((e) => e.toLowerCase())));
    const invalid = tokens.filter((e) => !EMAIL_RE.test(e));
    if (!valid.length) {
      return reply.code(400).send({
        error: invalid.length
          ? `No valid email addresses. Check: ${invalid.join(", ")}`
          : "Enter at least one email address.",
      });
    }
    const envq = await pool.query(
      `select id, title, status, pdf_file, source_file, sealed_file, doc_type, company, quote_data
       from envelope where id = $1`,
      [envId],
    );
    if (!envq.rowCount) return reply.code(404).send({ error: "Not found" });
    const e = envq.rows[0];
    const fileName: string | null =
      e.status === "completed" && e.sealed_file ? e.sealed_file : (e.pdf_file ?? e.source_file);
    if (!fileName) return reply.code(400).send({ error: "This document has no PDF to send yet." });
    const full = join(config.storageDir, fileName);
    if (!existsSync(full)) return reply.code(404).send({ error: "Document file is missing on disk." });
    const content = await readFile(full);
    const attachment = { filename: `${envelopeDocName(e)}.pdf`, content };
    const note = typeof body.note === "string" && body.note.trim() ? body.note : undefined;

    let sent = 0;
    const failed: string[] = [];
    for (const to of valid) {
      const res = await sendCopy({ to, senderName: id.name, title: e.title, note, attachment, envelopeId: envId });
      if (res.success) sent++;
      else failed.push(to);
    }
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'copy_sent', $3)`,
      [envId, id.email, `Emailed a copy to ${valid.length} recipient(s): ${valid.join(", ")}`],
    );
    logActivity(id.email, "Emailed a copy", `${e.title} → ${valid.join(", ")}`, envId);
    return { ok: true, sent, failed };
  });

  // Replace the copy-only "viewer" recipient list (people who receive the signed
  // PDF on completion but never sign). Kept separate from the signer list.
  app.put("/:id/cc", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const envId = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as { recipients?: { name?: string; email: string }[] };
    const list = (body.recipients ?? [])
      .map((r) => ({ name: (r.name ?? "").trim(), email: (r.email ?? "").trim() }))
      .filter((r) => EMAIL_RE.test(r.email))
      .map((r) => ({ name: r.name || r.email, email: r.email }));
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(`delete from recipient where envelope_id = $1 and role = 'viewer'`, [envId]);
      for (const r of list) {
        await client.query(
          `insert into recipient (envelope_id, name, email, role, sign_order, status)
           values ($1, $2, $3, 'viewer', 0, 'viewer')`,
          [envId, r.name, r.email],
        );
      }
      await client.query("commit");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
    const rows = await pool.query(
      `select id, name, email, role, sign_order, status from recipient
       where envelope_id = $1 and role = 'viewer' order by name`,
      [envId],
    );
    return { recipients: rows.rows };
  });

  // Manually email a reminder to a single recipient who hasn't completed their
  // part yet. Complements the automatic scheduled reminders — staff can nudge an
  // individual on demand from the document editor.
  app.post("/:id/recipients/:rid/remind", async (req, reply) => {
    const id = requireStaff(req, reply);
    if (!id) return;
    const { id: envId, rid } = req.params as { id: string; rid: string };
    const envq = await pool.query(`select id, title, status from envelope where id = $1`, [envId]);
    if (!envq.rowCount) return reply.code(404).send({ error: "Not found" });
    const env = envq.rows[0];
    if (env.status !== "sent" && env.status !== "partially_completed") {
      return reply
        .code(409)
        .send({ error: "Reminders can only be sent for a document that is out for signature." });
    }
    const recq = await pool.query(
      `select id, name, email, status, sign_token from recipient where id = $1 and envelope_id = $2`,
      [rid, envId],
    );
    if (!recq.rowCount) return reply.code(404).send({ error: "Recipient not found" });
    const r = recq.rows[0];
    if (r.status === "signed") {
      return reply.code(409).send({ error: `${r.name} has already completed this document.` });
    }
    if (r.status === "pending" || !r.sign_token) {
      return reply
        .code(409)
        .send({ error: `It isn't ${r.name}'s turn to sign yet.` });
    }
    const res = await sendPendingReminder({
      to: r.email,
      recipientName: r.name,
      title: env.title,
      url: `${config.publicBaseUrl}/sign/${r.sign_token}`,
      envelopeId: envId,
      recipientId: r.id,
    });
    if (!res.success) return reply.code(502).send({ error: "The reminder email could not be sent." });
    await pool.query(
      `insert into event (envelope_id, actor, type, detail) values ($1, $2, 'reminded', $3)`,
      [envId, id.email, `Reminder sent to ${r.name} <${r.email}>`],
    );
    // Suppress the automatic reminder for the rest of today so the recipient
    // isn't double-nudged.
    await pool.query(`update envelope set last_reminded_at = now() where id = $1`, [envId]);
    return { ok: true, sent: true };
  });
}
