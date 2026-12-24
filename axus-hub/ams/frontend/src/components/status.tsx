import { cn } from "@/lib/utils";
import { STATUS_LABEL, type Status } from "@/lib/api";

export const DOT: Record<Status, string> = {
  ok: "bg-green-500",
  warn: "bg-amber-500",
  crit: "bg-red-600",
  unknown: "bg-gray-400",
};

export const BAR: Record<Status, string> = {
  ok: "border-l-green-500",
  warn: "border-l-amber-500",
  crit: "border-l-red-600",
  unknown: "border-l-gray-400",
};

const PILL: Record<Status, string> = {
  ok: "bg-green-50 text-green-700 ring-green-200",
  warn: "bg-amber-50 text-amber-800 ring-amber-200",
  crit: "bg-red-50 text-red-700 ring-red-200",
  unknown: "bg-gray-100 text-gray-600 ring-gray-200",
};

export function Dot({ status, className }: { status: Status; className?: string }) {
  return <span className={cn("inline-block h-2.5 w-2.5 shrink-0 rounded-full", DOT[status], className)} />;
}

export function StatusPill({ status }: { status: Status }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1", PILL[status])}>
      <Dot status={status} className="h-1.5 w-1.5" />
      {STATUS_LABEL[status]}
    </span>
  );
}
