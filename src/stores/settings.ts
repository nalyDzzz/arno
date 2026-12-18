// SPDX-License-Identifier: GPL-3.0-or-later
import { create } from "zustand";

export type Theme = "system" | "light" | "dark";

export const SIDEBAR_MIN = 168;
export const SIDEBAR_MAX = 400;
export const SIDEBAR_DEFAULT = 216;

export interface Settings {
  theme: Theme;
  commentAuthor: string;
  authorTipShown: boolean;
  sidebarWidth: number;
  darkPages: boolean;
  /** Tint fillable form fields (the form bar's "Highlight fields"). */
  highlightFields: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  commentAuthor: "",
  authorTipShown: false,
  sidebarWidth: SIDEBAR_DEFAULT,
  darkPages: false,
  highlightFields: false,
};

interface SettingsState extends Settings {
  setCommentAuthor(author: string): void;
  claimAuthorTip(): boolean;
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
  const value = (saved && typeof saved === "object" ? saved : {}) as Partial<Settings> & { chosenCommentAuthor?: unknown };
  return {
    // Legacy commentAuthor could be an automatically saved Windows name.
    commentAuthor: typeof value.chosenCommentAuthor === "string" ? value.chosenCommentAuthor : "",
    authorTipShown: value.authorTipShown === true,
    theme: value.theme === "light" || value.theme === "dark" ? value.theme : "system",
    sidebarWidth:
      typeof value.sidebarWidth === "number"
        ? clampSidebarWidth(value.sidebarWidth)
        : SIDEBAR_DEFAULT,
    darkPages: value.darkPages === true,
    highlightFields: value.highlightFields === true,
  };
}

export const useSettings = create<SettingsState>()((set, get) => ({
  ...DEFAULT_SETTINGS,
  setCommentAuthor: (commentAuthor) => set({ commentAuthor }),
  claimAuthorTip() {
    if (get().authorTipShown || get().commentAuthor.trim()) return false;
    set({ authorTipShown: true });
    return true;
  },
  setTheme: (theme) => set({ theme }),
  setSidebarWidth: (width) => set({ sidebarWidth: clampSidebarWidth(width) }),
  setDarkPages: (darkPages) => set({ darkPages }),
  setHighlightFields: (highlightFields) => set({ highlightFields }),
  hydrate: (saved) => set(sanitizeSettings(saved)),
}));

export function settingsSnapshot(state: Settings) {
  return {
    chosenCommentAuthor: state.commentAuthor,
    authorTipShown: state.authorTipShown,
    theme: state.theme,
    sidebarWidth: state.sidebarWidth,
    darkPages: state.darkPages,
    highlightFields: state.highlightFields,
  };
}
