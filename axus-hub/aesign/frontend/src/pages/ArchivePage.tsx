import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Archive, ArchiveRestore, Copy, Download, Search, Trash2 } from "lucide-react";
import { api, type Envelope } from "@/lib/api";
import { Card, Input, SortHeader, ResizableTable, ScrollPane, StatusBadge } from "@/components/ui";
import { confirmDialog } from "@/lib/confirm";
import { dirCmp, useSort } from "@/lib/sort";

const DOC_TYPES = ["SOW", "MSA", "SOW & MSA", "BAA", "SLA", "Certificate of Completion", "Completion Form", "Quote"];

type ArchiveSortKey = "title" | "type" | "company" | "status" | "archived";

export function ArchivePage() {
  const [envelopes, setEnvelopes] = useState<Envelope[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filterType, setFilterType] = useState("all");
  const { key: sort, dir, toggle } = useSort<ArchiveSortKey>("archived", "desc");
  const nav = useNavigate();

  async function load() {
    setLoading(true);
    try {
      setEnvelopes(await api.listEnvelopes(true));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, []);

  async function restore(docId: string) {
    try {
      await api.restoreEnvelope(docId);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Restore failed");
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

  const filtered = envelopes.filter((e) => {
    if (filterType !== "all" && (e.doc_type ?? "") !== filterType) return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      if (!`${e.title} ${e.company ?? ""}`.toLowerCase().includes(q)) return false;
    }
    return true;
  });
  const sortVal = (e: Envelope): string | number =>
    ({
      title: e.title,
      type: e.doc_type ?? "",
      company: e.company ?? "",
      status: e.status,
      archived: Date.parse(e.archived_at ?? "") || 0,
    })[sort];
  const sorted = [...filtered].sort(
    (a, b) => dirCmp(sortVal(a), sortVal(b), dir) || a.title.localeCompare(b.title),
  );

  const when = (d?: string | null) =>
    d
      ? new Date(d).toLocaleString([], {
          month: "numeric",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "—";

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">Archive</h1>
        <p className="text-sm text-muted">
          Archived documents. Download or permanently delete them here.
        </p>
      </div>

      {error && <div className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search title or company…"
            className="pl-9"
          />
        </div>
        <select
          value={filterType}
          onChange={(e) => setFilterType(e.target.value)}
          className="rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none focus:border-brand"
        >
          <option value="all">All types</option>
          {DOC_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </div>

      <Card>
        {loading ? (
          <div className="p-8 text-center text-sm text-muted">Loading…</div>
        ) : envelopes.length === 0 ? (
          <div className="p-12 text-center">
            <Archive className="mx-auto h-8 w-8 text-muted" />
            <p className="mt-3 text-sm font-medium">Nothing archived yet</p>
            <p className="text-sm text-muted">
              Archive old documents from the Documents tab and they'll appear here.
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="p-12 text-center text-sm text-muted">No documents match your search.</div>
        ) : (
          <ScrollPane>
          <ResizableTable storageKey="archive" className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-muted">
                <SortHeader
                  label="Title"
                  active={sort === "title"}
                  dir={dir}
                  onClick={() => toggle("title")}
                  suffix={<span className="ml-1 normal-case tracking-normal text-muted">({filtered.length})</span>}
                />
                <SortHeader label="Type" active={sort === "type"} dir={dir} onClick={() => toggle("type")} />
                <SortHeader label="Company" active={sort === "company"} dir={dir} onClick={() => toggle("company")} />
                <SortHeader label="Status" active={sort === "status"} dir={dir} onClick={() => toggle("status")} />
                <SortHeader label="Archived" active={sort === "archived"} dir={dir} onClick={() => toggle("archived")} />
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((e) => (
                <tr key={e.id} className="group border-b border-line last:border-0">
                  <td className="px-4 py-3 font-medium">{e.title}</td>
                  <td className="px-4 py-3 text-muted">{e.doc_type ?? "—"}</td>
                  <td className="px-4 py-3 text-muted">{e.company ?? "—"}</td>
                  <td className="px-4 py-3">
                    <StatusBadge status={e.status} />
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-muted">{when(e.archived_at)}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-3">
                      <button
                        onClick={() => void restore(e.id)}
                        className="text-muted hover:text-brand"
                        title="Restore to Documents"
                      >
                        <ArchiveRestore className="h-4 w-4" />
                      </button>
                      {e.doc_type === "Quote" && (
                        <button
                          onClick={() => nav(`/quotes/new?from=${e.id}`)}
                          className="text-muted hover:text-brand"
                          title="Duplicate this quote (reuse its line items)"
                        >
                          <Copy className="h-4 w-4" />
                        </button>
                      )}
                      {e.pdf_file && (
                        <a
                          href={api.documentUrl(e.id)}
                          target="_blank"
                          rel="noopener"
                          className="text-muted hover:text-brand"
                          title={
                            e.status === "completed" ? "Download signed document" : "Download document"
                          }
                        >
                          <Download className="h-4 w-4" />
                        </a>
                      )}
                      <button
                        onClick={() => void del(e.id, e.title)}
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
  );
}
