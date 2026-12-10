import * as React from "react";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SortDir } from "@/lib/sort";

type ButtonVariant = "primary" | "outline" | "ghost" | "danger";

export function Button({
  className,
  variant = "primary",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  const base =
    "inline-flex items-center justify-center gap-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:pointer-events-none px-3.5 py-2";
  const variants: Record<ButtonVariant, string> = {
    primary: "btn-primary-grad text-brand-fg",
    outline: "border border-line bg-surface text-ink hover:bg-canvas",
    ghost: "text-ink hover:bg-canvas",
    danger: "bg-red-600 text-white hover:bg-red-700",
  };
  return <button className={cn(base, variants[variant], className)} {...props} />;
}

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("glass-card rounded-[var(--radius-card)]", className)}
      {...props}
    />
  );
}

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none placeholder:text-muted focus:border-brand focus:ring-2 focus:ring-brand/20",
        className,
      )}
      {...props}
    />
  );
}

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return <label className={cn("text-sm font-medium text-ink", className)} {...props} />;
}

const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: "Draft", cls: "bg-gray-100 text-gray-700" },
  sent: { label: "Sent", cls: "bg-blue-100 text-blue-700" },
  partially_completed: { label: "Partially Completed", cls: "bg-amber-100 text-amber-700" },
  completed: { label: "Completed", cls: "bg-green-100 text-green-700" },
  cancelled: { label: "Cancelled", cls: "bg-red-100 text-red-700" },
  declined: { label: "Declined", cls: "bg-red-100 text-red-700" },
  expired: { label: "Expired", cls: "bg-gray-200 text-gray-600" },
};

// A sortable table-header cell. Shows an up/down arrow when it's the active sort
// column and a neutral arrow otherwise. `suffix` is rendered after the label
// (e.g. a row count) and isn't part of the clickable sort control.
export function SortHeader({
  label,
  active,
  dir,
  onClick,
  className,
  suffix,
}: {
  label: string;
  active: boolean;
  dir: SortDir;
  onClick: () => void;
  className?: string;
  suffix?: React.ReactNode;
}) {
  return (
    <th className={cn("relative px-4 py-3 font-medium", className)}>
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "inline-flex items-center gap-1 uppercase tracking-wide",
          active ? "text-brand" : "hover:text-ink",
        )}
        title={`Sort by ${label.toLowerCase()}`}
      >
        {label}
        {active ? (
          dir === "asc" ? (
            <ArrowUp className="h-3 w-3" />
          ) : (
            <ArrowDown className="h-3 w-3" />
          )
        ) : (
          <ArrowUpDown className="h-3 w-3 opacity-60" />
        )}
      </button>
      {suffix}
      <ColResizer />
    </th>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const s = STATUS_META[status] ?? { label: status, cls: "bg-gray-100 text-gray-700" };
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium",
        s.cls,
      )}
    >
      {s.label}
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * Resizable table columns.
 * Wrap a table in <ResizableTable storageKey="..."> and every <SortHeader>
 * inside it (plus any <ColResizer/> placed in a plain <th className="relative">)
 * gets a drag handle on its right edge. Widths are remembered per browser in
 * localStorage; double-click any handle to go back to automatic widths.
 * ------------------------------------------------------------------------- */
type ResizeCtx = {
  start: (th: HTMLTableCellElement, e: React.PointerEvent) => void;
  reset: () => void;
};
const ResizeContext = React.createContext<ResizeCtx | null>(null);
const MIN_COL = 48;

export function ResizableTable({
  storageKey,
  className,
  children,
}: {
  storageKey: string;
  className?: string;
  children: React.ReactNode;
}) {
  const key = `aesign.colwidths.${storageKey}`;
  const tableRef = React.useRef<HTMLTableElement>(null);
  const [widths, setWidths] = React.useState<number[] | null>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(key) ?? "null");
      return Array.isArray(v) && v.every((n) => typeof n === "number") ? v : null;
    } catch {
      return null;
    }
  });

  // Drop saved widths if the column count changed (e.g. a column was added).
  React.useEffect(() => {
    const n = tableRef.current?.querySelectorAll("thead tr:first-child > th").length ?? 0;
    if (widths && n && widths.length !== n) {
      localStorage.removeItem(key);
      setWidths(null);
    }
  }, [widths, key]);

  const ctx = React.useMemo<ResizeCtx>(
    () => ({
      start: (th, e) => {
        e.preventDefault();
        e.stopPropagation();
        const table = tableRef.current;
        if (!table) return;
        const ths = Array.from(table.querySelectorAll<HTMLTableCellElement>("thead tr:first-child > th"));
        const base = ths.map((h) => Math.round(h.getBoundingClientRect().width));
        const i = th.cellIndex;
        const startX = e.clientX;
        let latest = base;
        const move = (ev: PointerEvent) => {
          latest = [...base];
          latest[i] = Math.max(MIN_COL, base[i] + ev.clientX - startX);
          setWidths(latest);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
          document.body.style.cursor = "";
          document.body.style.userSelect = "";
          localStorage.setItem(key, JSON.stringify(latest));
        };
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      },
      reset: () => {
        localStorage.removeItem(key);
        setWidths(null);
      },
    }),
    [key],
  );

  // Fixed layout once the user has sized anything: every column but the last
  // gets its width; the last (usually the actions column) takes what's left,
  // and the table may grow past the card (the wrapper scrolls sideways).
  const style: React.CSSProperties | undefined = widths
    ? { tableLayout: "fixed", width: "100%", minWidth: widths.reduce((a, b) => a + b, 0) }
    : undefined;

  return (
    <ResizeContext.Provider value={ctx}>
      <table ref={tableRef} className={className} style={style}>
        {widths && (
          <colgroup>
            {widths.map((w, i) => (
              <col key={i} style={i === widths.length - 1 ? { minWidth: w } : { width: w }} />
            ))}
          </colgroup>
        )}
        {children}
      </table>
    </ResizeContext.Provider>
  );
}

/** Drag handle on the right edge of a header cell (the <th> must be `relative`). */
export function ColResizer() {
  const ctx = React.useContext(ResizeContext);
  if (!ctx) return null;
  return (
    <span
      role="separator"
      aria-orientation="vertical"
      title="Drag to resize · double-click to reset all columns"
      onPointerDown={(e) => {
        const th = (e.currentTarget as HTMLElement).closest("th");
        if (th) ctx.start(th as HTMLTableCellElement, e);
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        e.stopPropagation();
        ctx.reset();
      }}
      className="absolute right-0 top-1/2 z-10 h-6 w-2 -translate-y-1/2 cursor-col-resize select-none touch-none border-r-2 border-line hover:border-brand"
    />
  );
}
