// SPDX-License-Identifier: GPL-3.0-or-later
// Short-lived confirmations and errors (DESIGN.md 2.10). At most three are
// shown, newest at the bottom. Info and success toasts time out in the
// component; errors stay until dismissed.
import { create } from "zustand";

export type ToastKind = "info" | "success" | "error";

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  kind: ToastKind;
  text: string;
  action?: ToastAction;
  /** Toasts with the same key replace each other instead of stacking. */
  key?: string;
  /** Stays until dismissed or replaced (progress that is still running). */
  sticky?: boolean;
}

export const MAX_TOASTS = 3;
export const TOAST_TIMEOUT_MS = 5000;

interface ToastsState {
  toasts: Toast[];
  show(toast: Omit<Toast, "id">): number;
  dismiss(id: number): void;
  clear(): void;
}

let counter = 0;

/** Adds a toast, replacing one with the same key and keeping the newest three. */
export function pushToast(toasts: readonly Toast[], toast: Toast, max = MAX_TOASTS): Toast[] {
  const rest = toast.key ? toasts.filter((item) => item.key !== toast.key) : [...toasts];
  rest.push(toast);
  while (rest.length > max) {
    // Drop the oldest that is not an error first; errors carry what failed.
    const oldest = rest.findIndex((item) => item.kind !== "error");
    rest.splice(oldest >= 0 && oldest < rest.length - 1 ? oldest : 0, 1);
  }
  return rest;
}

export const useToasts = create<ToastsState>()((set) => ({
  toasts: [],
  show(toast) {
    const id = ++counter;
    set((state) => ({ toasts: pushToast(state.toasts, { ...toast, id }) }));
    return id;
  },
  dismiss(id) {
    set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
  },
  clear() {
    set({ toasts: [] });
  },
}));

export function showToast(toast: Omit<Toast, "id">) {
  return useToasts.getState().show(toast);
}

/** Removes the toast with this key, if one is showing. */
export function dismissToast(key: string) {
  const toast = useToasts.getState().toasts.find((item) => item.key === key);
  if (toast) useToasts.getState().dismiss(toast.id);
}

/**
 * Updates a toast in place when one with the same key is showing, so
 * progress does not restart its entrance animation on every step.
 */
export function updateToast(toast: Omit<Toast, "id"> & { key: string }) {
  const state = useToasts.getState();
  const existing = state.toasts.find((item) => item.key === toast.key);
  if (!existing || existing.kind !== toast.kind) return state.show(toast);
  useToasts.setState({
    toasts: state.toasts.map((item) => (item.id === existing.id ? { ...toast, id: existing.id } : item)),
  });
  return existing.id;
}
