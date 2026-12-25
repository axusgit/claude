import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { cn } from "@/lib/utils";
export function Button({ className, variant = "primary", ...props }) {
    const base = "inline-flex items-center justify-center gap-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:pointer-events-none px-3.5 py-2";
    const variants = {
        primary: "bg-brand text-brand-fg hover:bg-brand-hover",
        outline: "border border-line bg-surface text-ink hover:bg-canvas",
        ghost: "text-ink hover:bg-canvas",
        danger: "bg-red-600 text-white hover:bg-red-700",
    };
    return _jsx("button", { className: cn(base, variants[variant], className), ...props });
}
export function Card({ className, ...props }) {
    return (_jsx("div", { className: cn("rounded-[var(--radius-card)] border border-line bg-surface shadow-sm", className), ...props }));
}
export function Input({ className, ...props }) {
    return (_jsx("input", { className: cn("w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none placeholder:text-muted focus:border-brand focus:ring-2 focus:ring-brand/20", className), ...props }));
}
export function Textarea({ className, ...props }) {
    return (_jsx("textarea", { className: cn("w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none placeholder:text-muted focus:border-brand focus:ring-2 focus:ring-brand/20", className), ...props }));
}
export function Select({ className, ...props }) {
    return (_jsx("select", { className: cn("h-[38px] w-full rounded-lg border border-line bg-surface px-3 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/20", className), ...props }));
}
export function Label({ className, ...props }) {
    return _jsx("label", { className: cn("text-sm font-medium text-ink", className), ...props });
}
// Centered modal shell (Axus convention: never native confirm/alert).
export function Modal({ title, children, onClose, width = "max-w-md", }) {
    return (_jsx("div", { className: "fixed inset-0 z-50 grid place-items-center bg-black/40 p-4", onClick: onClose, children: _jsxs("div", { className: cn("w-full rounded-[var(--radius-card)] border border-line bg-surface p-5 shadow-xl", width), onClick: (e) => e.stopPropagation(), children: [_jsx("h3", { className: "mb-3 text-base font-semibold", children: title }), children] }) }));
}
