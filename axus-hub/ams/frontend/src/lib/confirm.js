import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
// Centered confirm dialog (Axus convention — never native confirm/alert).
// Mount <ConfirmHost/> once near the app root; call confirmDialog() anywhere.
import { useEffect, useState } from "react";
import { Button, Modal } from "@/components/ui";
let open = null;
export function confirmDialog(opts) {
    return new Promise((resolve) => {
        if (open)
            open(opts, resolve);
        else
            resolve(false);
    });
}
export function ConfirmHost() {
    const [state, setState] = useState(null);
    useEffect(() => {
        open = (opts, resolve) => setState({ opts, resolve });
        return () => {
            open = null;
        };
    }, []);
    if (!state)
        return null;
    const { opts, resolve } = state;
    const done = (v) => {
        resolve(v);
        setState(null);
    };
    return (_jsxs(Modal, { title: opts.title, onClose: () => done(false), children: [opts.message && _jsx("p", { className: "mb-4 text-sm text-muted", children: opts.message }), _jsxs("div", { className: "flex justify-end gap-2", children: [_jsx(Button, { variant: "ghost", onClick: () => done(false), children: opts.cancelLabel ?? "Cancel" }), _jsx(Button, { variant: opts.danger ? "danger" : "primary", onClick: () => done(true), children: opts.confirmLabel ?? "Confirm" })] })] }));
}
