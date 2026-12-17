// SPDX-License-Identifier: GPL-3.0-or-later
import { create } from "zustand";

export type Theme = "system" | "light" | "dark";

export const SIDEBAR_MIN = 168;
export const SIDEBAR_MAX = 400;
export const SIDEBAR_DEFAULT = 216;

export interface Settings {
  theme: Theme;
  sidebarWidth: number;
  darkPages: boolean;
  /** Tint fillable form fields (the form bar's "Highlight fields"). */
  highlightFields: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  sidebarWidth: SIDEBAR_DEFAULT,
  darkPages: false,
  highlightFields: false,
};

interface SettingsState extends Settings {
  setTheme(theme: Theme): void;
  setSidebarWidth(width: number): void;
  setDarkPages(on: boolean): void;
  setHighlightFields(on: boolean): void;
  hydrate(saved: unknown): void;
}

export function clampSidebarWidth(width: number) {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT;
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, width)));
}

/** Accepts whatever was on disk and keeps only valid values. */
export function sanitizeSettings(saved: unknown): Settings {
  const value = (saved && typeof saved === "object" ? saved : {}) as Partial<Settings>;
  return {
    theme: value.theme === "light" || value.theme === "dark" ? value.theme : "system",
    sidebarWidth:
      typeof value.sidebarWidth === "number"
        ? clampSidebarWidth(value.sidebarWidth)
        : SIDEBAR_DEFAULT,
    darkPages: value.darkPages === true,
    highlightFields: value.highlightFields === true,
  };
}

export const useSettings = create<SettingsState>()((set) => ({
  ...DEFAULT_SETTINGS,
  setTheme: (theme) => set({ theme }),
  setSidebarWidth: (width) => set({ sidebarWidth: clampSidebarWidth(width) }),
  setDarkPages: (darkPages) => set({ darkPages }),
  setHighlightFields: (highlightFields) => set({ highlightFields }),
  hydrate: (saved) => set(sanitizeSettings(saved)),
}));

export function settingsSnapshot(state: Settings): Settings {
  return {
    theme: state.theme,
    sidebarWidth: state.sidebarWidth,
    darkPages: state.darkPages,
    highlightFields: state.highlightFields,
  };
}
