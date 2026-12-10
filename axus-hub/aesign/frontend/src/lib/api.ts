export interface SignField {
  type: "signature" | "date" | "name" | "title" | "text" | "checkbox" | "select";
  page: number; // 1-based
  x: number;
  y: number;
  w: number;
  h: number;
  axus?: boolean; // detection only: this signature sits under an Axus heading
}
export interface SignSlot {
  role: string;
  fields: SignField[];
  axus?: boolean; // detection only: Axus's signature block
}

export interface Envelope {
  id: string;
  title: string;
  status: string;
  created_by?: string;
  created_at: string;
  sent_at?: string | null;
  completed_at?: string | null;
  source_file?: string | null;
  pdf_file?: string | null;
  sequential?: boolean;
  doc_type?: string | null;
  company?: string | null;
  doc_number?: string | null;
  reminder_interval?: string | null;
  reminder_time?: string | null;
  reminder_dow?: number | null;
  reminder_dom?: number | null;
  recipients?: { name: string; status: string }[];
  quote_data?: QuoteData | null;
  field_layout?: SignSlot[] | null;
  archived?: boolean;
  archived_at?: string | null;
  offline_record?: boolean;
  contract_expires_on?: string | null; // YYYY-MM-DD
  contract_reminder_weeks?: number | null; // 1-8; null = Not Applicable
  contract_reminder_sent_at?: string | null;
  invoice_number?: string | null; // editable only once Completed
  deleted?: boolean;
  deleted_at?: string | null;
}

export interface Recipient {
  id?: string;
  name: string;
  email: string;
  role: string; // signer | viewer | approver
  sign_order: number;
  status?: string;
  decline_reason?: string | null;
  // Most-recent outbound email outcome for this recipient (from email_log).
  // last_send_ok === true means the mail server accepted the submission.
  last_send_ok?: boolean | null;
  last_send_error?: string | null;
  last_send_response?: string | null;
  last_send_at?: string | null;
}

export interface EmailLogEntry {
  recipient_id: string | null;
  to_email: string;
  kind: string; // invite | reminder | completed | progress | declined
  success: boolean;
  message_id: string | null;
  smtp_response: string | null;
  error: string | null;
  at: string;
}

export type FieldType = "signature" | "name" | "title" | "initials" | "date" | "text" | "checkbox" | "select";

export interface Field {
  id?: string;
  recipient_id?: string | null;
  type: FieldType;
  page: number;
  x: number; // normalized 0..1 (top-left)
  y: number;
  w: number;
  h: number;
  value?: string | null;
  required?: boolean;
  grp?: string | null; // checkboxes sharing a grp are mutually exclusive (radio)
  options?: string[] | null; // choices for a "select" (dropdown) field
  fkey?: string | null; // role marker (e.g. "entity_other", "entity_other_text")
}

export interface EnvelopeDetail {
  envelope: Envelope;
  recipients: Recipient[];
  fields: Field[];
  events: { actor: string; type: string; detail: string | null; ip?: string | null; at: string }[];
  emailLog?: EmailLogEntry[];
}

async function req<T>(path: string, opts: RequestInit = {}): Promise<T> {
  // Only set a JSON content-type when there's actually a body — otherwise Fastify
  // rejects the empty body ("Body cannot be empty when content-type is json").
  const headers: Record<string, string> = { ...(opts.headers as Record<string, string> | undefined) };
  if (opts.body != null) headers["Content-Type"] = "application/json";
  const res = await fetch(`/api${path}`, { ...opts, headers });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  listEnvelopes: (archived = false) =>
    req<{ envelopes: Envelope[] }>(`/envelopes?archived=${archived}`).then((r) => r.envelopes),
  createEnvelope: (data: {
    title: string;
    doc_type?: string;
    company?: string;
    doc_number?: string;
    reminder_interval?: string;
  }) =>
    req<{ envelope: Envelope }>("/envelopes", {
      method: "POST",
      body: JSON.stringify(data),
    }).then((r) => r.envelope),
  // Create a document from a copy the CUSTOMER already signed outside eSign
  // (exchanged by email). Nobody is notified; Axus then signs it in-app.
  createFromSignedCopy: (
    file: File,
    data: {
      doc_type: string;
      company: string;
      title?: string;
      doc_number?: string;
      signer_name: string;
      signer_email?: string;
    },
  ) => {
    const fd = new FormData();
    // Text fields BEFORE the file so the server sees them with the file part.
    for (const [k, v] of Object.entries(data)) if (v) fd.append(k, v);
    fd.append("file", file);
    return fetch("/api/envelopes/offline-signed", { method: "POST", body: fd }).then(async (res) => {
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Upload failed (${res.status})`);
      }
      return ((await res.json()) as { envelope: Envelope }).envelope;
    });
  },
  getEnvelope: (id: string) => req<EnvelopeDetail>(`/envelopes/${id}`),
  uploadDocument: (id: string, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return fetch(`/api/envelopes/${id}/document`, { method: "POST", body: fd }).then(
      async (res) => {
        if (!res.ok) {
          const body = await res.json().catch(() => null);
          throw new Error(body?.error ?? `Upload failed (${res.status})`);
        }
        return res.json() as Promise<{
          ok: boolean;
          pdf: string | null;
          replaced?: boolean;
          removedFields?: number;
        }>;
      },
    );
  },
  // Upload a copy signed OFFLINE (wet ink). `manualSignerIds` = the recipients
  // who actually signed on this paper copy; the rest still e-sign on it. Omitting
  // them means everyone signed on the copy (completes it immediately).
  uploadSignedCopy: (id: string, file: File, manualSignerIds?: string[]) => {
    const fd = new FormData();
    fd.append("file", file);
    const qs =
      manualSignerIds && manualSignerIds.length
        ? `?signers=${encodeURIComponent(manualSignerIds.join(","))}`
        : "";
    return fetch(`/api/envelopes/${id}/upload-signed${qs}`, { method: "POST", body: fd }).then(
      async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error || `Upload failed (${res.status})`);
        }
        return res.json() as Promise<{
          ok: boolean;
          completed: boolean;
          awaiting?: { name: string; email: string }[];
          invited?: number;
        }>;
      },
    );
  },
  saveRecipients: (id: string, recipients: Recipient[]) =>
    req<{ recipients: Recipient[] }>(`/envelopes/${id}/recipients`, {
      method: "PUT",
      body: JSON.stringify({ recipients }),
    }).then((r) => r.recipients),
  saveFields: (id: string, fields: Field[]) =>
    req<{ ok: boolean }>(`/envelopes/${id}/fields`, {
      method: "PUT",
      body: JSON.stringify({ fields }),
    }),
  updateEnvelope: (
    id: string,
    patch: {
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
    },
  ) =>
    req<{ envelope: Envelope }>(`/envelopes/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((r) => r.envelope),
  applyTemplate: (id: string) =>
    req<{ ok: boolean; applied: boolean }>(`/envelopes/${id}/apply-template`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  sendEnvelope: (id: string) =>
    req<{ ok: boolean; results: { email: string; sent: boolean }[] }>(`/envelopes/${id}/send`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  // Counter-sign as Axus in-app after send: returns the /sign URL to open.
  axusSign: (id: string) =>
    req<{ ok: boolean; url: string }>(`/envelopes/${id}/axus-sign`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  // Sign AS AXUS directly, in-app, on any document (incl. completed / a customer
  // copy with no Axus block): place the needed fields, fill them all (each field
  // carries its final value — signature/initials as a PNG data-URL, text/date/
  // checkbox as strings), and seal it in. Emails the finished copy to the Axus
  // team + the signer only.
  axusSelfSign: (
    id: string,
    data: {
      consent: boolean;
      fields: { type: FieldType; page: number; x: number; y: number; w: number; h: number; value?: string }[];
    },
  ) =>
    req<{ ok: boolean; completed: boolean; sha256: string; emailed?: boolean }>(`/envelopes/${id}/axus-selfsign`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  // The un-sealed working PDF (no appended certificate) — the base the Axus
  // in-app signing overlay renders so placed coordinates map onto the seal.
  workingDocumentUrl: (id: string) => `/api/envelopes/${id}/document?working=1`,
  deleteEnvelope: (id: string) =>
    req<{ ok: boolean }>(`/envelopes/${id}`, { method: "DELETE" }),
  // Recycle Bin: list soft-deleted docs, restore to Documents, or purge forever.
  listDeleted: () =>
    req<{ envelopes: Envelope[] }>(`/envelopes?deleted=true`).then((r) => r.envelopes),
  restoreFromBin: (id: string) =>
    req<{ ok: boolean }>(`/envelopes/${id}/restore`, { method: "POST", body: JSON.stringify({}) }),
  archiveEnvelope: (id: string) =>
    req<{ ok: boolean }>(`/envelopes/${id}/archive`, { method: "POST", body: JSON.stringify({}) }),
  purgeEnvelope: (id: string) =>
    req<{ ok: boolean }>(`/envelopes/${id}/purge`, { method: "DELETE" }),
  purgeBinPreview: (days: number) =>
    req<{ days: number; count: number }>(`/envelopes/purge-preview?days=${days}`),
  purgeBinOld: (days: number) =>
    req<{ ok: boolean; purged: number }>(`/envelopes/purge-bin`, {
      method: "POST",
      body: JSON.stringify({ days }),
    }),
  archivePreview: (days: number) =>
    req<{ days: number; count: number }>(`/envelopes/archive-preview?days=${days}`),
  archiveOld: (days: number) =>
    req<{ ok: boolean; archived: number }>(`/envelopes/archive`, {
      method: "POST",
      body: JSON.stringify({ days }),
    }),
  restoreEnvelope: (id: string) =>
    req<{ ok: boolean }>(`/envelopes/${id}/unarchive`, { method: "POST", body: JSON.stringify({}) }),
  storageUsage: () =>
    req<{ bytes: number; files: number; documents: number }>(`/envelopes/storage`),
  cancelEnvelope: (id: string) =>
    req<{ ok: boolean }>(`/envelopes/${id}/cancel`, { method: "POST", body: JSON.stringify({}) }),
  resendEnvelope: (id: string) =>
    req<{ ok: boolean; sent: number }>(`/envelopes/${id}/resend`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  remindRecipient: (id: string, rid: string) =>
    req<{ ok: boolean; sent: boolean }>(`/envelopes/${id}/recipients/${rid}/remind`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  // Email a plain PDF copy to non-signers (sends the sealed copy if completed,
  // otherwise the current working PDF).
  sendCopy: (id: string, emails: string[], note?: string) =>
    req<{ ok: boolean; sent: number; failed: string[] }>(`/envelopes/${id}/send-copy`, {
      method: "POST",
      body: JSON.stringify({ emails, note }),
    }),
  // Replace the copy-only "viewer" recipients (get the signed PDF on completion,
  // never sign).
  saveCc: (id: string, recipients: { name: string; email: string }[]) =>
    req<{ recipients: Recipient[] }>(`/envelopes/${id}/cc`, {
      method: "PUT",
      body: JSON.stringify({ recipients }),
    }).then((r) => r.recipients),
  documentUrl: (id: string) => `/api/envelopes/${id}/document`,
  templatePreviewUrl: (type: string, company: string, docNumber = "") =>
    `/api/envelopes/template-preview?type=${encodeURIComponent(type)}&company=${encodeURIComponent(company)}&doc_number=${encodeURIComponent(docNumber)}`,
};

// --- Activity log (system-wide movement trail) ---
export interface ActivityEntry {
  id: string;
  at: string;
  actor: string | null;
  action: string;
  detail: string | null;
}

export const activityApi = {
  list: (q = "") =>
    req<{ activity: ActivityEntry[] }>(`/activity${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`).then(
      (r) => r.activity,
    ),
};

// --- Contacts (reusable recipient list, shared across staff) ---
export interface Contact {
  id: string;
  name: string;
  email: string;
  company?: string | null;
}

export const contactsApi = {
  list: () => req<{ contacts: Contact[] }>("/contacts").then((r) => r.contacts),
  add: (c: { name: string; email: string; company?: string }) =>
    req<{ contact: Contact }>("/contacts", { method: "POST", body: JSON.stringify(c) }).then(
      (r) => r.contact,
    ),
  update: (id: string, patch: { name?: string; email?: string; company?: string }) =>
    req<{ contact: Contact }>(`/contacts/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((r) => r.contact),
  remove: (id: string) => req<{ ok: boolean }>(`/contacts/${id}`, { method: "DELETE" }),
  import: (contacts: { name: string; email: string; company?: string }[]) =>
    req<{ imported: number; skipped: number }>("/contacts/import", {
      method: "POST",
      body: JSON.stringify({ contacts }),
    }),
};

// --- Companies (associated with each document) ---
export interface Company {
  id: string;
  name: string;
  address?: string | null;
  phone?: string | null;
}

// --- Quotes (generated documents) ---
export interface QuoteItem {
  qty: number;
  item: string;
  description: string;
  unit_price: number;
  discount: number;
}
export interface QuoteData {
  quote_number: string;
  quote_date: string;
  valid_until?: string;
  customer: { company: string; contact?: string; address?: string; phone?: string };
  salesperson?: string;
  job?: string;
  shipping_method?: string;
  delivery_date?: string;
  payment_terms?: string;
  due_date?: string;
  items: QuoteItem[];
  tax?: string;
  notes?: string;
}

// AI-extracted draft quote (from uploaded docs/notes) — QuoteData minus the
// system-assigned number/date; everything optional since the model fills what
// the documents support.
export type AiQuoteDraft = Omit<QuoteData, "quote_number" | "quote_date"> & {
  customer: { company: string; contact?: string; address?: string; phone?: string };
};

export const quotesApi = {
  templateUrl: () => "/api/quotes/template",
  create: (title: string, quote: QuoteData, recipient?: { name: string; email: string }) =>
    req<{ envelope: Envelope }>("/quotes", {
      method: "POST",
      body: JSON.stringify({ title, quote, recipient }),
    }).then((r) => r.envelope),
  update: (id: string, title: string, quote: QuoteData, recipient?: { name: string; email: string }) =>
    req<{ envelope: Envelope }>(`/quotes/${id}`, {
      method: "PUT",
      body: JSON.stringify({ title, quote, recipient }),
    }).then((r) => r.envelope),
  // Analyze up to 5 documents + pasted text into a draft quote (AI). Returns the
  // extracted data (not persisted) + any per-file warnings.
  analyze: (files: File[], text: string) => {
    const fd = new FormData();
    for (const f of files.slice(0, 5)) fd.append("files", f);
    if (text.trim()) fd.append("text", text);
    return fetch("/api/quotes/analyze", { method: "POST", body: fd }).then(async (res) => {
      const body = (await res.json().catch(() => ({}))) as { quote?: AiQuoteDraft; warnings?: string[]; error?: string };
      if (!res.ok) throw new Error(body.error || `Analysis failed (${res.status})`);
      return { quote: body.quote as AiQuoteDraft, warnings: body.warnings ?? [] };
    });
  },
};

export const companiesApi = {
  list: () => req<{ companies: Company[] }>("/companies").then((r) => r.companies),
  add: (data: { name: string; address?: string; phone?: string }) =>
    req<{ company: Company }>("/companies", { method: "POST", body: JSON.stringify(data) }).then(
      (r) => r.company,
    ),
  update: (id: string, patch: { name?: string; address?: string; phone?: string }) =>
    req<{ company: Company }>(`/companies/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }).then((r) => r.company),
  remove: (id: string) => req<{ ok: boolean }>(`/companies/${id}`, { method: "DELETE" }),
};

// --- Public signer API (token-based, no auth) ---
export interface SignView {
  envelope: { id: string; title: string; status: string };
  recipient: { name: string; email: string; status: string };
  fields: Field[];
  alreadySigned: boolean;
}

export const signApi = {
  get: (token: string) =>
    fetch(`/api/sign/${token}`).then(async (r) => {
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || `HTTP ${r.status}`);
      return r.json() as Promise<SignView>;
    }),
  documentUrl: (token: string) => `/api/sign/${token}/document`,
  complete: (token: string, consent: boolean, fields: { id: string; value: string }[]) =>
    fetch(`/api/sign/${token}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent, fields }),
    }).then(async (r) => {
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || `HTTP ${r.status}`);
      return r.json() as Promise<{ ok: boolean; completed: boolean }>;
    }),
  decline: (token: string, reason: string) =>
    fetch(`/api/sign/${token}/decline`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    }).then(async (r) => {
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error || `HTTP ${r.status}`);
      return r.json() as Promise<{ ok: boolean; declined: boolean }>;
    }),
};
