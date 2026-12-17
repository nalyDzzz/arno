// SPDX-License-Identifier: GPL-3.0-or-later
// Organize mode state: the selection and focus per tab (by page id, so it
// survives moves, undo and redo), the thumbnail size (saved between
// sessions), and the Organize dialog that is open.
import { create } from "zustand";
import { followPage } from "../document/pageList";
import { onPageListChange } from "../document/pageListEvents";
import type { DocTab } from "../stores/tabs";
import { useTabs } from "../stores/tabs";
import { DEFAULT_SIZE, clampSize } from "./gridLayout";
import { EMPTY_SELECTION, pruneSelection, type GridSelection } from "./selection";

export type OrganizeDialog =
  | { kind: "signed"; title: string; certified: boolean; resolve: (go: boolean) => void }
  | { kind: "insertFile"; tabId: string; path: string }
  | { kind: "insertImages"; tabId: string; paths: string[] }
  | { kind: "split"; tabId: string }
  | { kind: "merge"; tabId: string; paths: string[] }
  | { kind: "imagesToPdf"; tabId?: string; paths: string[] }
  | { kind: "exportImages"; tabId: string }
  | { kind: "stamp"; tabId: string; stamp: "watermark" | "header" | "numbers" }
  | { kind: "removeStamps"; tabId: string }
  | { kind: "password"; fileName: string; wrong: boolean; resolve: (password: string | null) => void };

interface OrganizeState {
  selections: Record<string, GridSelection>;
  /** Thumbnail width in the grid, CSS pixels. */
  size: number;
  dialog: OrganizeDialog | null;
  /** Pages that just turned (id to clockwise degrees), for the turn animation. */
  turned: Record<string, Readonly<Record<string, number>>>;
  setSelection(tabId: string, selection: GridSelection): void;
  setSize(size: number): void;
  openDialog(dialog: OrganizeDialog): void;
  closeDialog(): void;
  setTurned(tabId: string, turned: Record<string, number>): void;
  forgetTab(tabId: string): void;
  hydrate(saved: unknown): void;
}

/**
 * Answers a dialog that someone awaits with "no" when it closes or another
 * replaces it without an answer, so no flow waits forever. An answer given
 * first wins: a promise settles once.
 */
export function settleDialog(dialog: OrganizeDialog | null) {
  if (dialog?.kind === "password") dialog.resolve(null);
  else if (dialog?.kind === "signed") dialog.resolve(false);
}

export const useOrganize = create<OrganizeState>()((set, get) => ({
  selections: {},
  size: DEFAULT_SIZE,
  dialog: null,
  turned: {},
  setSelection: (tabId, selection) =>
    set((state) =>
      state.selections[tabId] === selection ? state : { selections: { ...state.selections, [tabId]: selection } },
    ),
  setSize: (size) => set({ size: clampSize(size) }),
  openDialog: (dialog) => {
    settleDialog(get().dialog);
    set({ dialog });
  },
  closeDialog: () => {
    settleDialog(get().dialog);
    set({ dialog: null });
  },
  setTurned: (tabId, turned) => set((state) => ({ turned: { ...state.turned, [tabId]: turned } })),
  forgetTab: (tabId) =>
    set((state) => {
      const selections = { ...state.selections };
      const turned = { ...state.turned };
      delete selections[tabId];
      delete turned[tabId];
      return { selections, turned };
    }),
  hydrate: (saved) => {
    const size = (saved as { size?: unknown } | undefined)?.size;
    if (typeof size === "number" && Number.isFinite(size)) set({ size: clampSize(size) });
  },
}));

export function selectionFor(tabId: string): GridSelection {
  return useOrganize.getState().selections[tabId] ?? EMPTY_SELECTION;
}

export function useSelection(tabId: string): GridSelection {
  return useOrganize((state) => state.selections[tabId] ?? EMPTY_SELECTION);
}

/** What is saved between sessions. */
export function organizeSnapshot(state: Pick<OrganizeState, "size">) {
  return { size: state.size };
}

// The selection follows its pages; a removed focus moves to the page that
// took its place. Pages that turned are remembered for the grid to animate.
onPageListChange(({ docId, change }) => {
  const store = useOrganize.getState();
  for (const tab of useTabs.getState().tabs) {
    if (tab.kind !== "doc" || tab.doc?.docId !== docId) continue;
    const ids = change.after.map((page) => page.id);
    const current = store.selections[tab.id];
    if (current) {
      const focusIndex = current.focus ? change.before.findIndex((page) => page.id === current.focus) : -1;
      const fallback = focusIndex >= 0 ? (ids[followPage(change, focusIndex)] ?? null) : null;
      store.setSelection(tab.id, pruneSelection(current, ids, fallback));
    }
    const turned: Record<string, number> = {};
    for (const [id, degrees] of change.changed) if (degrees !== undefined) turned[id] = degrees;
    store.setTurned(tab.id, turned);
  }
});

export function docTab(tabId: string): (DocTab & { doc: NonNullable<DocTab["doc"]> }) | undefined {
  const tab = useTabs.getState().tabs.find((item) => item.id === tabId);
  return tab?.kind === "doc" && tab.status === "ready" && tab.doc ? (tab as DocTab & { doc: NonNullable<DocTab["doc"]> }) : undefined;
}
