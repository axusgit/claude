import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Archive, CalendarDays, Check, Circle, Copy, Download, FilePen, FileSignature, HardDrive, Hash, Pencil, Plus, Search, Send, Trash2, X } from "lucide-react";
import { api, companiesApi, contactsApi, type Company, type Contact, type Envelope } from "@/lib/api";
import { Button, Card, Input, SortHeader, ResizableTable, ScrollPane, StatusBadge } from "@/components/ui";
import { confirmDialog } from "@/lib/confirm";
import { dirCmp, useSort } from "@/lib/sort";

// Company / Status / Date-range filters are remembered in this browser until set back to
// "All" (best-effort: storage may be unavailable, e.g. private windows).
const FILTER_KEY = "aesign.documents.filters";
function loadFilters(): { company?: string; status?: string; range?: string } {
  try {
    return JSON.parse(localStorage.getItem(FILTER_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
}
function saveFilters(f: { company: string; status: string; range: string }) {
  try {
    if (f.company === "all" && f.status === "all" && f.range === "all") localStorage.removeItem(FILTER_KEY);
    else localStorage.setItem(FILTER_KEY, JSON.stringify(f));
  } catch {
    /* ignore */
  }
}

/** Left-hand company list for the Documents page: "All companies" on top, then every
 *  company with documents (plus a remembered selection). Fills the viewport height and
 *  scrolls on its own, like the documents table. */
function CompanySidebar({
  companies,
  counts,
  total,
  selected,
  onSelect,
}: {
  companies: string[];
  counts: Map<string, number>;
  total: number;
  selected: string;
  onSelect: (c: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState("");
  useLayoutEffect(() => {
    const fit = () => {
      const el = ref.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top + window.scrollY;
      el.style.maxHeight = `${Math.max(240, Math.floor(window.innerHeight - top - 24))}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, []);
  const shown = companies.filter((c) => !q.trim() || c.toLowerCase().includes(q.trim().toLowerCase()));
  const item = (key: string, label: string, n: number, bold = false) => {
    const active = selected === key;
    return (
      <button
        key={key}
        type="button"
        onClick={() => onSelect(key)}
        title={label}
        className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors ${
          active ? "bg-brand text-brand-fg" : "text-ink hover:bg-canvas hover:text-brand"
        } ${bold ? "font-semibold" : ""}`}
      >
        <span className="truncate">{label}</span>
        <span className={`shrink-0 text-xs ${active ? "text-brand-fg/90" : "text-muted"}`}>{n}</span>
      </button>
    );
  };
  return (
    <Card className="w-60 shrink-0 p-0">
      <div ref={ref} className="flex flex-col overflow-hidden">
        <div className="space-y-2 border-b border-line p-2.5">
          {item("all", "All companies", total, true)}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <input
              aria-label="Find a company"
              placeholder="Find a company"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              className="h-8 w-full rounded-md border border-line bg-transparent pl-8 pr-2 text-sm outline-none focus:border-brand"
            />
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2.5">
          {shown.length === 0 ? (
            <p className="px-2.5 py-1.5 text-xs text-muted">No matching companies.</p>
          ) : (
            shown.map((c) => item(c, c, counts.get(c) ?? 0))
          )}
        </div>
      </div>
    </Card>
  );
}

type DocSortKey = "title" | "type" | "company" | "status" | "created" | "expires" | "invoice";

// Contract expiration (set on the document page): date + reminder lead time.
function ExpirationCell({ e }: { e: Envelope }) {
  const d = e.contract_expires_on ? String(e.contract_expires_on).slice(0, 10) : "";
  if (!d) return <span className="text-muted">N/A</span>;
  const [y, m, day] = d.split("-").map(Number);
  const date = new Date(y, m - 1, day);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const expired = date < today;
  const w = e.contract_reminder_weeks;
  return (
    <div className="leading-tight">
      <div className={expired ? "font-medium text-red-600" : "text-ink"}>
        {date.toLocaleDateString([], { month: "numeric", day: "numeric", year: "numeric" })}
        {expired ? " (expired)" : ""}
      </div>
      <div className="text-[11px] text-muted">
        {e.contract_reminder_sent_at
          ? "Reminder sent"
          : w
            ? `Remind ${w} wk${w === 1 ? "" : "s"} before`
            : "No reminder"}
      </div>
    </div>
  );
}

// Invoice # — editable inline, but only once the document is Completed.
// "Created" date-range filter. Preset N = the last N days counted back from now;
// "custom" uses the From/To date pickers (whole local days, inclusive).
const DATE_PRESETS = [
  { value: "1", label: "Last 1 day" },
  { value: "7", label: "Last 7 days" },
  { value: "30", label: "Last 30 days" },
  { value: "60", label: "Last 60 days" },
  { value: "90", label: "Last 90 days" },
];
function inDateRange(iso: string, range: string, from: string, to: string): boolean {
  if (range === "all") return true;
  const t = Date.parse(iso);
  if (!t) return false;
  if (range === "custom") {
    if (from && t < new Date(`${from}T00:00:00`).getTime()) return false;
    if (to && t > new Date(`${to}T23:59:59.999`).getTime()) return false;
    return true;
  }
  const days = Number(range);
  return t >= Date.now() - days * 86_400_000;
}

const FIELD =
  "h-10 rounded-lg border bg-surface text-sm outline-none transition-colors focus:border-brand";
const fieldTone = (active: boolean) => (active ? "border-brand text-brand" : "border-line");

/** Text input with a leading icon and an inline clear button. */
function IconInput({
  icon: Icon,
  value,
  onChange,
  placeholder,
  className,
  label,
}: {
  icon: typeof Search;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  className?: string;
  label: string;
}) {
  return (
    <div className={"relative " + (className ?? "")}>
      <Icon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
      <input
        type="text"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onChange("")}
        className={`${FIELD} ${fieldTone(!!value.trim())} w-full pl-9 pr-8 placeholder:text-muted`}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label={`Clear ${label}`}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

function InvoiceCell({
  e,
  onSaved,
  onError,
}: {
  e: Envelope;
  onSaved: (inv: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [val, setVal] = useState(e.invoice_number ?? "");
  const [saving, setSaving] = useState(false);
  useEffect(() => setVal(e.invoice_number ?? ""), [e.invoice_number]);
  const enabled = e.status === "completed";
  async function commit() {
    const next = val.trim();
    if (next === (e.invoice_number ?? "")) return;
    setSaving(true);
    try {
      const r = await api.updateEnvelope(e.id, { invoice_number: next || null });
      onSaved(r.invoice_number ?? null);
    } catch (err) {
      setVal(e.invoice_number ?? "");
      onError(err instanceof Error ? err.message : "Could not save the invoice number");
    } finally {
      setSaving(false);
    }
  }
  return (
    <input
      value={val}
      disabled={!enabled || saving}
      placeholder={enabled ? "Add #" : "—"}
      title={enabled ? (val ? `${val} (press Enter to save)` : "Invoice number (press Enter to save)") : "Available once the document is Completed"}
      onChange={(ev) => setVal(ev.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(ev) => {
        if (ev.key === "Enter") (ev.target as HTMLInputElement).blur();
        if (ev.key === "Escape") {
          setVal(e.invoice_number ?? "");
          (ev.target as HTMLInputElement).blur();
        }
      }}
      maxLength={60}
      className="w-full min-w-[6rem] rounded-md border border-line bg-surface px-2 py-1 text-sm outline-none focus:border-brand disabled:cursor-not-allowed disabled:border-transparent disabled:bg-transparent disabled:text-muted"
    />
  );
}

const DOC_TYPES = ["SOW", "MSA", "SOW & MSA", "BAA", "SLA", "Certificate of Completion", "Completion Form", "Quote"];
// Types that open a pre-filled template on creation (deferred until Save). BAA is a
// stored file; SLA and Certificate of Completion are generated on the fly. Quotes are separate.
const TEMPLATE_TYPES = ["BAA", "SLA", "Certificate of Completion"];

function fmtBytes(n: number): string {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < u.length - 1);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
}

export function EnvelopeList() {
  const [envelopes, setEnvelopes] = useState<Envelope[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [storage, setStorage] = useState<{ bytes: number; files: number; documents: number } | null>(
    null,
  );

  async function resend(e: Envelope) {
    try {
      const r = await api.resendEnvelope(e.id);
      setNotice(`Resent the signing link to ${r.sent} recipient(s).`);
      setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Resend failed");
    }
  }

  // Bulk cleanup by document age.
  const ARCHIVE_OPTIONS = [
    { days: 1, label: "1 day" },
    { days: 7, label: "7 days" },
    { days: 30, label: "30 days" },
    { days: 60, label: "60 days" },
    { days: 90, label: "90 days" },
    { days: 183, label: "183 days" },
    { days: 365, label: "1 year" },
    { days: 1095, label: "3 years" },
    { days: 1825, label: "5 years" },
    { days: 3650, label: "10 years" },
  ];
  const [showArchive, setShowArchive] = useState(false);
  const [archiveDays, setArchiveDays] = useState(365);
  const [archiveCount, setArchiveCount] = useState<number | null>(null);
  const [archiving, setArchiving] = useState(false);

  async function loadArchiveCount(days: number) {
    setArchiveCount(null);
    try {
      setArchiveCount((await api.archivePreview(days)).count);
    } catch {
      setArchiveCount(null);
    }
  }
  function openArchive() {
    setShowArchive(true);
    void loadArchiveCount(archiveDays);
  }
  async function doArchive() {
    setArchiving(true);
    try {
      const r = await api.archiveOld(archiveDays);
      setShowArchive(false);
      setNotice(`Archived ${r.archived} document(s) — moved to the Archive tab.`);
      setTimeout(() => setNotice(null), 4000);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Archive failed");
    } finally {
      setArchiving(false);
    }
  }
  const [creating, setCreating] = useState(false);
  const [docType, setDocType] = useState("SOW");
  const [company, setCompany] = useState("");
  const [docNumber, setDocNumber] = useState("");
  // BAA can use the Axus-generated template (default) or an uploaded document.
  const [baaMode, setBaaMode] = useState<"template" | "upload">("template");
  const isCoc = docType === "Certificate of Completion";
  // "Customer already signed": the document was exchanged by email outside eSign
  // and came back signed. Create the record from that copy (any type), then Axus
  // signs it in-app. Nobody is notified.
  const [source, setSource] = useState<"esign" | "signed">("esign");
  const isSigned = source === "signed";
  const [custFile, setCustFile] = useState<File | null>(null);
  const [custTitle, setCustTitle] = useState("");
  const [signerName, setSignerName] = useState("");
  const [signerEmail, setSignerEmail] = useState("");
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [uploadingCust, setUploadingCust] = useState(false);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [editDoc, setEditDoc] = useState<Envelope | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editType, setEditType] = useState("SOW");
  const [editCompany, setEditCompany] = useState("");
  const [search, setSearch] = useState("");
  const [filterType, setFilterType] = useState("all");
  const [filterStatus, setFilterStatus] = useState(() => loadFilters().status ?? "all");
  const [filterCompany, setFilterCompany] = useState(() => loadFilters().company ?? "all");
  const [filterRange, setFilterRange] = useState(() => loadFilters().range ?? "all");
  const [rangeFrom, setRangeFrom] = useState("");
  const [rangeTo, setRangeTo] = useState("");
  const [invoiceQ, setInvoiceQ] = useState("");
  useEffect(
    () => saveFilters({ company: filterCompany, status: filterStatus, range: filterRange === "custom" ? "all" : filterRange }),
    [filterCompany, filterStatus, filterRange],
  );
  const anyFilter =
    !!search.trim() ||
    !!invoiceQ.trim() ||
    filterType !== "all" ||
    filterCompany !== "all" ||
    filterStatus !== "all" ||
    filterRange !== "all";
  function clearFilters() {
    setSearch("");
    setInvoiceQ("");
    setFilterType("all");
    setFilterCompany("all");
    setFilterStatus("all");
    setFilterRange("all");
    setRangeFrom("");
    setRangeTo("");
  }
  const companyOptions = Array.from(
    new Set(envelopes.map((e) => (e.company ?? "").trim()).filter(Boolean)),
  ).sort((a, b) => a.localeCompare(b));
  const companyCounts = new Map<string, number>();
  for (const e of envelopes) {
    const c = (e.company ?? "").trim();
    if (c) companyCounts.set(c, (companyCounts.get(c) ?? 0) + 1);
  }
  // Keep a remembered company selectable even if it has no docs right now.
  const sidebarCompanies = [...new Set([...companyOptions, ...(filterCompany !== "all" ? [filterCompany] : [])])].sort(
    (a, b) => a.localeCompare(b),
  );
  const { key: sort, dir, toggle } = useSort<DocSortKey>("created", "desc");
  const nav = useNavigate();

  const filtered = envelopes.filter((e) => {
    if (filterType !== "all" && (e.doc_type ?? "") !== filterType) return false;
    if (filterStatus !== "all" && e.status !== filterStatus) return false;
    if (filterCompany !== "all" && (e.company ?? "").trim() !== filterCompany) return false;
    if (!inDateRange(e.created_at, filterRange, rangeFrom, rangeTo)) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      if (!`${e.title} ${e.company ?? ""}`.toLowerCase().includes(q)) return false;
    }
    if (invoiceQ.trim()) {
      // Ignore a leading "#" and spaces so "#128 185" finds "128185".
      const norm = (v: string) => v.toLowerCase().replace(/[#\s]/g, "");
      if (!norm(e.invoice_number ?? "").includes(norm(invoiceQ))) return false;
    }
    return true;
  });
  const sortVal = (e: Envelope): string | number =>
    ({
      title: e.title,
      type: e.doc_type ?? "",
      company: e.company ?? "",
      status: e.status,
      created: Date.parse(e.created_at) || 0,
      // No expiration sorts after every dated one (ascending).
      expires: e.contract_expires_on ? String(e.contract_expires_on).slice(0, 10) : "9999-99-99",
      invoice: e.invoice_number ?? "",
    })[sort];
  const sorted = [...filtered].sort(
    (a, b) => dirCmp(sortVal(a), sortVal(b), dir) || a.title.localeCompare(b.title),
  );

  async function load() {
    setLoading(true);
    try {
      setEnvelopes(await api.listEnvelopes());
      api.storageUsage().then(setStorage).catch(() => {});
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    companiesApi.list().then(setCompanies).catch(() => {});
    contactsApi.list().then(setContacts).catch(() => {});
  }, []);

  async function createFromSigned() {
    if (!custFile || !company.trim() || !signerName.trim()) return;
    if (isCoc && !docNumber.trim()) return;
    setUploadingCust(true);
    setError(null);
    try {
      const env = await api.createFromSignedCopy(custFile, {
        doc_type: docType,
        company: company.trim(),
        title: custTitle.trim() || undefined,
        doc_number: docNumber.trim() || undefined,
        signer_name: signerName.trim(),
        signer_email: signerEmail.trim() || undefined,
      });
      // Straight into the in-app Axus signature.
      nav(`/envelopes/${env.id}?axussign=1`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploadingCust(false);
    }
  }

  async function create() {
    if (!company.trim()) return;
    if (isCoc && !docNumber.trim()) return; // Document Number is required for a COC
    if (docType === "Quote") {
      nav(`/quotes/new?company=${encodeURIComponent(company.trim())}`);
      return;
    }
    // BAA → "Upload my own": create the envelope now and hand off to the editor's
    // upload step (same as a SOW), instead of opening the Axus BAA template.
    if (docType === "BAA" && baaMode === "upload") {
      const env = await api.createEnvelope({
        title: `${company.trim()} BAA`,
        doc_type: "BAA",
        company: company.trim(),
      });
      nav(`/envelopes/${env.id}`);
      return;
    }
    // Template-backed types (BAA, Certificate of Completion) are DEFERRED — open
    // the editor in "new" mode showing the filled template; nothing is saved
    // until the user clicks Save.
    if (TEMPLATE_TYPES.includes(docType)) {
      const dn = docNumber.trim() ? `&doc_number=${encodeURIComponent(docNumber.trim())}` : "";
      nav(
        `/envelopes/new?doc_type=${encodeURIComponent(docType)}&company=${encodeURIComponent(company.trim())}${dn}`,
      );
      return;
    }
    // Upload-based types (SOW / MSA / SOW & MSA): no title is asked — a
    // placeholder is used until the uploaded document's file name replaces it.
    const env = await api.createEnvelope({
      title: `${company.trim()} ${docType}`,
      doc_type: docType,
      company: company.trim(),
    });
    nav(`/envelopes/${env.id}`);
  }

  function openEdit(e: Envelope) {
    setEditDoc(e);
    setEditTitle(e.title);
    setEditType(e.doc_type ?? "SOW");
    setEditCompany(e.company ?? "");
  }
  async function saveEdit() {
    if (!editDoc || !editTitle.trim() || !editCompany.trim()) return;
    try {
      await api.updateEnvelope(editDoc.id, {
        title: editTitle.trim(),
        doc_type: editType,
        company: editCompany.trim(),
      });
      setEditDoc(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    }
  }

  async function del(docId: string, docTitle: string) {
    if (
      !(await confirmDialog({
        title: "Move to Recycle Bin",
        message: `Move "${docTitle}" to the Recycle Bin? You can restore it within 90 days.`,
        confirmText: "Move",
        danger: true,
      }))
    )
      return;
    try {
      await api.deleteEnvelope(docId);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Documents</h1>
          <p className="text-sm text-muted">Send SOWs, MSAs, and contracts for signature.</p>
          {storage && (
            <p className="mt-1 inline-flex items-center gap-1.5 text-xs text-muted">
              <HardDrive className="h-3.5 w-3.5" />
              <span>
                <span className="font-medium text-ink">{fmtBytes(storage.bytes)}</span> used across{" "}
                {storage.documents} document{storage.documents === 1 ? "" : "s"}
              </span>
            </p>
          )}
        </div>
        <Button onClick={() => setCreating((v) => !v)}>
          <Plus className="h-4 w-4" /> New document
        </Button>
      </div>

      {notice && (
        <div className="rounded-lg bg-green-50 p-3 text-sm text-green-700">{notice}</div>
      )}
      {error && <div className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      {creating && (
        <Card className="space-y-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Document</label>
              <p className="pt-2 text-sm text-muted">
                {isSigned
                  ? "Upload the copy the customer signed and returned; you'll sign as Axus next."
                  : docType === "Quote"
                  ? "You'll build the quote on the next step."
                  : docType === "BAA"
                    ? baaMode === "upload"
                      ? "You'll upload your own BAA document next — its file name becomes the title."
                      : "The Axus BAA template opens pre-filled with the company & date — nothing is saved until you click Save."
                    : TEMPLATE_TYPES.includes(docType)
                      ? `The ${docType} template opens pre-filled with the company & date — nothing is saved until you click Save.`
                      : "You'll upload the document next — its file name becomes the title."}
              </p>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Type</label>
              <select
                value={docType}
                onChange={(e) => setDocType(e.target.value)}
                className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
              >
                {DOC_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="space-y-1.5">
            <label className="text-sm font-medium">How is it being signed?</label>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  ["esign", "Send for e-signature"],
                  ["signed", "Customer already signed (upload their copy)"],
                ] as ["esign" | "signed", string][]
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setSource(mode)}
                  className={
                    "rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors " +
                    (source === mode ? "border-brand bg-brand/10 text-brand" : "border-line hover:bg-canvas")
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            {isSigned && (
              <p className="text-xs text-muted">
                For a document sent to the customer by email and returned signed. The record is created from
                their copy, then you sign as Axus. Nobody is notified.
              </p>
            )}
          </div>
          {isSigned && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">
                  Customer-signed PDF <span className="text-brand">*</span>
                </label>
                <input
                  type="file"
                  accept=".pdf,application/pdf"
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null;
                    setCustFile(f);
                    if (f) setCustTitle(f.name.replace(/\.[^.]+$/, ""));
                  }}
                  className="block w-full text-sm file:mr-3 file:rounded-lg file:border file:border-line file:bg-surface file:px-3 file:py-1.5 file:text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Document name</label>
                <Input
                  placeholder="Defaults to the file name"
                  value={custTitle}
                  onChange={(e) => setCustTitle(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">
                  Signed by (customer) <span className="text-brand">*</span>
                </label>
                {contacts.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      const c = contacts.find((x) => x.id === e.target.value);
                      if (c) {
                        setSignerName(c.name);
                        setSignerEmail(c.email);
                        if (!company.trim() && c.company) setCompany(c.company);
                      }
                    }}
                    className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
                  >
                    <option value="">Pick from your contacts…</option>
                    {[...contacts]
                      .sort(
                        (a, b) =>
                          Number((b.company ?? "").toLowerCase() === company.trim().toLowerCase()) -
                            Number((a.company ?? "").toLowerCase() === company.trim().toLowerCase()) ||
                          a.name.localeCompare(b.name),
                      )
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.email}){c.company ? ` · ${c.company}` : ""}
                        </option>
                      ))}
                  </select>
                )}
                <Input placeholder="Name" value={signerName} onChange={(e) => setSignerName(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">
                  Customer email <span className="font-normal text-muted">(optional, record only)</span>
                </label>
                <Input
                  placeholder="name@company.com"
                  value={signerEmail}
                  onChange={(e) => setSignerEmail(e.target.value)}
                />
              </div>
            </div>
          )}
          {docType === "BAA" && !isSigned && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">BAA source</label>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    ["template", "Axus BAA template"],
                    ["upload", "Upload my own"],
                  ] as ["template" | "upload", string][]
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => setBaaMode(mode)}
                    className={
                      "rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors " +
                      (baaMode === mode
                        ? "border-brand bg-brand/10 text-brand"
                        : "border-line hover:bg-canvas")
                    }
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="grid items-end gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Company</label>
              {companies.length > 0 && (
                <select
                  value=""
                  onChange={(e) => e.target.value && setCompany(e.target.value)}
                  className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
                >
                  <option value="">Pick from your companies…</option>
                  {companies.map((c) => (
                    <option key={c.id} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
              <Input
                placeholder="Company name"
                value={company}
                onChange={(e) => setCompany(e.target.value)}
              />
            </div>
            {isSigned ? (
              <Button
                className="w-fit"
                onClick={() => void createFromSigned()}
                disabled={
                  uploadingCust ||
                  !custFile ||
                  !company.trim() ||
                  !signerName.trim() ||
                  (isCoc && !docNumber.trim())
                }
              >
                {uploadingCust ? "Uploading…" : "Upload & sign as Axus"}
              </Button>
            ) : (
              <Button
                className="w-fit"
                onClick={() => void create()}
                disabled={!company.trim() || (isCoc && !docNumber.trim())}
              >
                {docType === "Quote" || TEMPLATE_TYPES.includes(docType) ? "Continue" : "Create & open"}
              </Button>
            )}
          </div>
          {isCoc && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">
                Document Number <span className="text-brand">*</span>
                <span className="ml-1 font-normal text-muted">(the referenced agreement #; required)</span>
              </label>
              <Input
                placeholder="e.g. PCHG-2025-SAL-002-1.0"
                value={docNumber}
                onChange={(e) => setDocNumber(e.target.value)}
                className="sm:max-w-xs"
              />
            </div>
          )}
        </Card>
      )}

      <div className="flex items-start gap-4">
      {!loading && !error && envelopes.length > 0 && (
        <CompanySidebar
          companies={sidebarCompanies}
          counts={companyCounts}
          total={envelopes.length}
          selected={filterCompany}
          onSelect={setFilterCompany}
        />
      )}
      <div className="min-w-0 flex-1 space-y-5">
      {!loading && !error && envelopes.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <IconInput
              icon={Search}
              label="search"
              placeholder="Search title or company"
              value={search}
              onChange={setSearch}
              className="w-72 max-w-full"
            />
            <IconInput
              icon={Hash}
              label="invoice number"
              placeholder="Invoice #"
              value={invoiceQ}
              onChange={setInvoiceQ}
              className="w-40"
            />
            <div className="relative">
              <CalendarDays className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
              <select
                aria-label="Created date range"
                title="Filter by the date the document was created"
                value={filterRange}
                onChange={(e) => setFilterRange(e.target.value)}
                className={`${FIELD} ${fieldTone(filterRange !== "all")} pl-9 pr-2`}
              >
                <option value="all">Any date</option>
                {DATE_PRESETS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
                <option value="custom">Custom range…</option>
              </select>
            </div>
            {filterRange === "custom" && (
              <div className="flex items-center gap-1.5">
                <input
                  type="date"
                  aria-label="From date"
                  value={rangeFrom}
                  max={rangeTo || undefined}
                  onChange={(e) => setRangeFrom(e.target.value)}
                  className={`${FIELD} ${fieldTone(!!rangeFrom)} px-2`}
                />
                <span className="text-xs text-muted">to</span>
                <input
                  type="date"
                  aria-label="To date"
                  value={rangeTo}
                  min={rangeFrom || undefined}
                  onChange={(e) => setRangeTo(e.target.value)}
                  className={`${FIELD} ${fieldTone(!!rangeTo)} px-2`}
                />
              </div>
            )}
            <select
              aria-label="Type"
              value={filterType}
              onChange={(e) => setFilterType(e.target.value)}
              className={`${FIELD} ${fieldTone(filterType !== "all")} px-2`}
            >
              <option value="all">All types</option>
              {DOC_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <select
              aria-label="Status"
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              title="Status filter (remembered until set back to All statuses)"
              className={`${FIELD} ${fieldTone(filterStatus !== "all")} px-2`}
            >
              <option value="all">All statuses</option>
              <option value="draft">Draft</option>
              <option value="sent">Sent</option>
              <option value="partially_completed">Partially Completed</option>
              <option value="completed">Completed</option>
              <option value="declined">Declined</option>
              <option value="expired">Expired</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>
          <div className="flex h-5 items-center gap-3 text-xs text-muted">
            <span>
              {anyFilter ? (
                <>
                  Showing <span className="font-medium text-ink">{filtered.length}</span> of {envelopes.length} documents
                </>
              ) : (
                <>{envelopes.length} documents</>
              )}
            </span>
            {anyFilter && (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-canvas hover:text-brand"
              >
                <X className="h-3 w-3" />
                Clear all filters
              </button>
            )}
          </div>
        </div>
      )}

      <Card>
        {loading ? (
          <div className="p-8 text-center text-sm text-muted">Loading…</div>
        ) : error ? (
          <div className="p-8 text-center text-sm text-red-600">{error}</div>
        ) : envelopes.length === 0 ? (
          <div className="p-12 text-center">
            <FileSignature className="mx-auto h-8 w-8 text-muted" />
            <p className="mt-3 text-sm font-medium">No documents yet</p>
            <p className="text-sm text-muted">Create your first document to get started.</p>
          </div>
        ) : (
          <ScrollPane>
          <ResizableTable storageKey="documents" className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-muted">
                <SortHeader className="px-2.5" label="Title" active={sort === "title"} dir={dir} onClick={() => toggle("title")} />
                <SortHeader className="px-2.5" label="Type" active={sort === "type"} dir={dir} onClick={() => toggle("type")} />
                <SortHeader className="px-2.5" label="Company" active={sort === "company"} dir={dir} onClick={() => toggle("company")} />
                <SortHeader className="px-2.5" label="Status" active={sort === "status"} dir={dir} onClick={() => toggle("status")} />
                <SortHeader className="px-2.5" label="Created" active={sort === "created"} dir={dir} onClick={() => toggle("created")} />
                <SortHeader className="px-2.5" label="Expiration" active={sort === "expires"} dir={dir} onClick={() => toggle("expires")} />
                <SortHeader className="px-2.5" label="Invoice #" active={sort === "invoice"} dir={dir} onClick={() => toggle("invoice")} />
                <th className="px-2.5 py-3 text-right">
                  <button
                    onClick={openArchive}
                    className="text-muted hover:text-brand"
                    title="Archive documents older than a chosen age"
                  >
                    <Archive className="h-4 w-4" />
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {sorted.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-muted">
                    No documents match your search.
                  </td>
                </tr>
              )}
              {sorted.map((e) => (
                <tr
                  key={e.id}
                  className="cursor-pointer border-b border-line last:border-0 hover:bg-canvas"
                  onClick={() => nav(`/envelopes/${e.id}`)}
                >
                  <td className="px-2.5 py-3 font-medium">{e.title}</td>
                  <td className="px-2.5 py-3">
                    {e.doc_type ? (
                      <span className="rounded-full bg-brand/10 px-2 py-0.5 text-xs font-medium text-brand">
                        {e.doc_type}
                      </span>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </td>
                  <td className="px-2.5 py-3 text-muted">{e.company ?? "—"}</td>
                  <td className="px-2.5 py-3">
                    <span className="group relative inline-block">
                      <StatusBadge status={e.status} />
                      {e.recipients && e.recipients.length > 0 && (
                        <span className="pointer-events-none absolute left-0 top-full z-20 mt-1 hidden w-max min-w-[190px] rounded-lg border border-line bg-surface p-2 text-xs shadow-lg group-hover:block">
                          {e.recipients.map((r, i) => (
                            <span key={i} className="flex items-center gap-1.5 py-0.5">
                              {r.status === "signed" ? (
                                <Check className="h-3 w-3 shrink-0 text-green-600" />
                              ) : (
                                <Circle className="h-3 w-3 shrink-0 text-muted" />
                              )}
                              <span className={r.status === "signed" ? "text-ink" : "text-muted"}>
                                {r.name}
                              </span>
                              <span className="ml-auto pl-3 text-muted">
                                {r.status === "signed" ? "signed" : "not signed"}
                              </span>
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-3 leading-tight text-muted">
                    <div>
                      {new Date(e.created_at).toLocaleDateString([], {
                        month: "numeric",
                        day: "numeric",
                        year: "numeric",
                      })}
                    </div>
                    <div className="text-[11px]">
                      {new Date(e.created_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-3">
                    <ExpirationCell e={e} />
                  </td>
                  <td
                    className="px-2.5 py-3"
                    // Only the editable (Completed) cell swallows the row click.
                    onClick={(ev) => e.status === "completed" && ev.stopPropagation()}
                  >
                    <InvoiceCell
                      e={e}
                      onSaved={(inv) =>
                        setEnvelopes((list) => list.map((x) => (x.id === e.id ? { ...x, invoice_number: inv } : x)))
                      }
                      onError={setError}
                    />
                  </td>
                  <td className="px-2.5 py-3">
                    <div className="flex items-center justify-end gap-2.5 whitespace-nowrap">
                      {e.doc_type === "Quote" && e.status === "draft" && (
                        <button
                          onClick={(ev) => {
                            ev.stopPropagation();
                            nav(`/quotes/new?edit=${e.id}`);
                          }}
                          className="text-muted hover:text-brand"
                          title="Edit this quote (regenerate without creating a new one)"
                        >
                          <FilePen className="h-4 w-4" />
                        </button>
                      )}
                      {e.doc_type === "Quote" && (
                        <button
                          onClick={(ev) => {
                            ev.stopPropagation();
                            nav(`/quotes/new?from=${e.id}`);
                          }}
                          className="text-muted hover:text-brand"
                          title="Duplicate this quote (reuse its line items)"
                        >
                          <Copy className="h-4 w-4" />
                        </button>
                      )}
                      <button
                        onClick={(ev) => {
                          ev.stopPropagation();
                          openEdit(e);
                        }}
                        className="text-muted hover:text-brand"
                        title="Edit title, type, company"
                      >
                        <Pencil className="h-4 w-4" />
                      </button>
                      {(e.status === "sent" || e.status === "partially_completed") && (
                        <button
                          onClick={(ev) => {
                            ev.stopPropagation();
                            void resend(e);
                          }}
                          className="text-muted hover:text-brand"
                          title="Resend the signing link to anyone who hasn't signed"
                        >
                          <Send className="h-4 w-4" />
                        </button>
                      )}
                      {e.pdf_file && (
                        <a
                          href={api.documentUrl(e.id)}
                          target="_blank"
                          rel="noopener"
                          onClick={(ev) => ev.stopPropagation()}
                          className="text-muted hover:text-brand"
                          title={
                            e.status === "completed" ? "Download signed document" : "Download document"
                          }
                        >
                          <Download className="h-4 w-4" />
                        </a>
                      )}
                      <button
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void del(e.id, e.title);
                        }}
                        className="text-muted hover:text-red-600"
                        title="Delete document"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </ResizableTable>
          </ScrollPane>
        )}
      </Card>
      </div>
      </div>

      {editDoc && (
        <div
          className="fixed inset-0 z-20 grid place-items-center bg-black/40 p-4"
          onClick={() => setEditDoc(null)}
        >
          <div
            className="w-full max-w-md rounded-[var(--radius-card)] border border-line bg-surface p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-3 font-semibold">Edit document</h3>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Title</label>
                <Input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Type</label>
                <select
                  value={editType}
                  onChange={(e) => setEditType(e.target.value)}
                  className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
                >
                  {DOC_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Company</label>
                {companies.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => e.target.value && setEditCompany(e.target.value)}
                    className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
                  >
                    <option value="">Pick from your companies…</option>
                    {companies.map((c) => (
                      <option key={c.id} value={c.name}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                )}
                <Input
                  value={editCompany}
                  onChange={(e) => setEditCompany(e.target.value)}
                  placeholder="Company name"
                />
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditDoc(null)}>
                Cancel
              </Button>
              <Button
                onClick={() => void saveEdit()}
                disabled={!editTitle.trim() || !editCompany.trim()}
              >
                Save
              </Button>
            </div>
          </div>
        </div>
      )}

      {showArchive && (
        <div className="fixed inset-0 z-30 grid place-items-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-[var(--radius-card)] border border-line bg-surface p-5">
            <h3 className="font-semibold">Archive old documents</h3>
            <p className="mt-1 text-sm text-muted">
              Move every document older than the selected age to the <span className="font-medium">Archive</span> tab.
              Nothing is deleted — they stay downloadable there, and you can delete them individually later.
            </p>
            <label className="mt-3 block text-sm font-medium">Older than</label>
            <select
              value={archiveDays}
              onChange={(e) => {
                const d = Number(e.target.value);
                setArchiveDays(d);
                void loadArchiveCount(d);
              }}
              className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
            >
              {ARCHIVE_OPTIONS.map((o) => (
                <option key={o.days} value={o.days}>
                  {o.label}
                </option>
              ))}
            </select>
            <div className="mt-3 rounded-lg bg-canvas p-3 text-sm">
              {archiveCount === null ? (
                "Counting…"
              ) : (
                <span>
                  <span className="font-semibold text-brand">{archiveCount}</span> document
                  {archiveCount === 1 ? "" : "s"} will be moved to Archive.
                </span>
              )}
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setShowArchive(false)} disabled={archiving}>
                Cancel
              </Button>
              <Button onClick={() => void doArchive()} disabled={archiving || !archiveCount}>
                {archiving ? "Archiving…" : `Archive ${archiveCount ?? 0}`}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
