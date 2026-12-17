// SPDX-License-Identifier: GPL-3.0-or-later
// Toast stack (DESIGN.md 2.10): bottom center of the content area, never
// takes focus, announced politely (errors assertively). F6 reaches it.
import { CircleAlert, CircleCheck, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TOAST_TIMEOUT_MS, useToasts, type Toast } from "../stores/toasts";
import { Icon, IconButton, cx } from "./controls";
import styles from "./Toasts.module.css";

function ToastItem({ toast }: { toast: Toast }) {
  const dismiss = useToasts((state) => state.dismiss);
  const [held, setHeld] = useState(false);
  const remaining = useRef(TOAST_TIMEOUT_MS);

  useEffect(() => {
    if (toast.kind === "error" || toast.sticky || held) return;
    const started = performance.now();
    const timer = window.setTimeout(() => dismiss(toast.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(1000, remaining.current - (performance.now() - started));
    };
  }, [toast.id, toast.kind, toast.sticky, held, dismiss]);

  return (
    <div
      className={cx(styles.toast, toast.kind === "error" && styles.error)}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false);
      }}
    >
      {toast.kind !== "info" && (
        <span className={styles.icon}>
          <Icon icon={toast.kind === "error" ? CircleAlert : CircleCheck} />
        </span>
      )}
      <span className={styles.text}>{toast.text}</span>
      {toast.action && (
        <button
          type="button"
          className={styles.action}
          onClick={() => {
            dismiss(toast.id);
            toast.action!.run();
          }}
        >
          {toast.action.label}
        </button>
      )}
      <IconButton
        icon={X}
        small
        label="Dismiss"
        tip={null}
        className={styles.close}
        onClick={() => dismiss(toast.id)}
      />
    </div>
  );
}

export function Toasts() {
  const toasts = useToasts((state) => state.toasts);
  const errors = toasts.filter((toast) => toast.kind === "error");
  const others = toasts.filter((toast) => toast.kind !== "error");
  return (
    <div className={styles.region} data-region="toasts" aria-label="Notifications" role="region">
      {/* Separate live regions so errors interrupt and the rest wait. */}
      <div aria-live="assertive" className={styles.stack}>
        {errors.map((toast) => (
          <ToastItem key={toast.id} toast={toast} />
        ))}
      </div>
      <div aria-live="polite" className={styles.stack}>
        {others.map((toast) => (
          <ToastItem key={toast.id} toast={toast} />
        ))}
      </div>
    </div>
  );
}
