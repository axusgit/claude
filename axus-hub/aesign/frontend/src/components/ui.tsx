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
  // v2: widths are stored as percentages of the table width (always sum to 100).
  const key = `aesign.colwidths.v2.${storageKey}`;
  const tableRef = React.useRef<HTMLTableElement>(null);
  const [widths, setWidths] = React.useState<number[] | null>(() => {
    try {
      localStorage.removeItem(`aesign.colwidths.${storageKey}`); // old px format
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
      // Splitter behaviour: dragging the divider after column i moves space
      // between column i and column i+1, so the table always fills its width.
      start: (th, e) => {
        e.preventDefault();
        e.stopPropagation();
        const table = tableRef.current;
        if (!table) return;
        const ths = Array.from(table.querySelectorAll<HTMLTableCellElement>("thead tr:first-child > th"));
        const i = th.cellIndex;
        if (i >= ths.length - 1) return;
        const px = ths.map((h) => h.getBoundingClientRect().width);
        const total = px.reduce((x, y) => x + y, 0) || 1;
        const startX = e.clientX;
        const pair = px[i] + px[i + 1];
        const toPct = (arr: number[]) => arr.map((w) => (w / total) * 100);
        let latest = toPct(px);
        const move = (ev: PointerEvent) => {
          const left = Math.min(pair - MIN_COL, Math.max(MIN_COL, px[i] + ev.clientX - startX));
          const next = [...px];
          next[i] = left;
          next[i + 1] = pair - left;
          latest = toPct(next);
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

  const style: React.CSSProperties | undefined = widths ? { tableLayout: "fixed", width: "100%" } : undefined;

  return (
    <ResizeContext.Provider value={ctx}>
      <table ref={tableRef} className={cn("sticky-head", className)} style={style}>
        {widths && (
          <colgroup>
            {widths.map((w, i) => (
              <col key={i} style={{ width: `${w}%` }} />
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
      title="Drag to resize · double-click to reset to automatic widths"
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

/* ---------------------------------------------------------------------------
 * Fixed-viewport scroll pane for long tables.
 * Sizes itself to fill the window from its top edge down (minus a bottom gap)
 * and locks page scrolling while mounted, so everything above it (app bar,
 * page title, filters) and the sticky column headers never move — only the
 * rows scroll. Re-measures on window resize and whenever content above it
 * changes height (banners, filter rows wrapping, custom date range, …).
 * On very small windows (pane would be < MIN_PANE) it falls back to normal
 * page scrolling.
 * ------------------------------------------------------------------------- */
const MIN_PANE = 240;
const BOTTOM_GAP = 24;

export function ScrollPane({ className, children }: { className?: string; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const prevOverflow = root.style.overflow;
    let raf = 0;

    const fit = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        // Measure relative to the document so a stale page scroll offset doesn't skew it.
        const top = el.getBoundingClientRect().top + window.scrollY;
        const h = Math.floor(window.innerHeight - top - BOTTOM_GAP);
        if (h >= MIN_PANE) {
          window.scrollTo(0, 0);
          root.style.overflow = "hidden";
          el.style.maxHeight = `${h}px`;
        } else {
          root.style.overflow = prevOverflow;
          el.style.maxHeight = "";
        }
      });
    };

    fit();
    // The page fades/slides in (main.view-in); measure again once it settles.
    const settle = window.setTimeout(fit, 450);
    window.addEventListener("resize", fit);
    const ro = new ResizeObserver(fit);
    // Anything above the pane changing height moves its top edge.
    let n: Element | null = el.parentElement;
    while (n && n !== document.body) {
      ro.observe(n);
      let sib = n.previousElementSibling;
      while (sib) {
        ro.observe(sib);
        sib = sib.previousElementSibling;
      }
      n = n.parentElement;
    }
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(settle);
      window.removeEventListener("resize", fit);
      ro.disconnect();
      root.style.overflow = prevOverflow;
    };
  }, []);

  return (
    <div ref={ref} className={cn("overflow-auto overscroll-contain rounded-[inherit]", className)}>
      {children}
    </div>
  );
}
