// SPDX-License-Identifier: GPL-3.0-or-later
// Window-level UI state that is neither a tab nor a setting: open dialogs,
// full screen, and the file drop overlay.
import { create } from "zustand";

export type DialogKind = "settings" | "shortcuts" | "properties" | "about" | "openLink" | "flattenForm";

interface UiState {
  dialog: DialogKind | null;
  /** The external link waiting for confirmation ("openLink" dialog). */
  link: string | null;
  fullscreen: boolean;
  /** Number of files being dragged over the window, or 0. */
  dropCount: number;
  /** The engine thread is gone (`engineUnavailable`); only a restart helps. */
  engineDown: boolean;
  openDialog(dialog: DialogKind): void;
  confirmLink(uri: string): void;
  closeDialog(): void;
  setFullscreen(on: boolean): void;
  setDropCount(count: number): void;
  setEngineDown(): void;
}

export const useUi = create<UiState>()((set) => ({
  dialog: null,
  link: null,
  fullscreen: false,
  dropCount: 0,
  engineDown: false,
  openDialog: (dialog) => set({ dialog }),
  confirmLink: (link) => set({ dialog: "openLink", link }),
  closeDialog: () => set({ dialog: null, link: null }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  setDropCount: (dropCount) => set({ dropCount }),
  setEngineDown: () => set({ engineDown: true }),
}));
