// SPDX-License-Identifier: GPL-3.0-or-later
// Window-level UI state that is neither a tab nor a setting: open dialogs,
// full screen, and the file drop overlay.
import { create } from "zustand";

export type DialogKind = "settings" | "shortcuts" | "properties" | "about";

interface UiState {
  dialog: DialogKind | null;
  fullscreen: boolean;
  /** Number of files being dragged over the window, or 0. */
  dropCount: number;
  /** The engine thread is gone (`engineUnavailable`); only a restart helps. */
  engineDown: boolean;
  openDialog(dialog: DialogKind): void;
  closeDialog(): void;
  setFullscreen(on: boolean): void;
  setDropCount(count: number): void;
  setEngineDown(): void;
}

export const useUi = create<UiState>()((set) => ({
  dialog: null,
  fullscreen: false,
  dropCount: 0,
  engineDown: false,
  openDialog: (dialog) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
  setFullscreen: (fullscreen) => set({ fullscreen }),
  setDropCount: (dropCount) => set({ dropCount }),
  setEngineDown: () => set({ engineDown: true }),
}));
