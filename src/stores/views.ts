// SPDX-License-Identifier: GPL-3.0-or-later
// Per-tab view state: zoom, fit, rotation, current page, sidebar and mode.
// The viewer writes it as the user scrolls and zooms; toolbar and shortcuts
// read it. Scrolling itself is driven through viewer controllers.
import { create } from "zustand";
import type { Anchor, Rotation } from "../viewer/layout";
import type { FitMode } from "../viewer/zoom";

export type Mode = "read" | "annotate" | "organize";
export type Tool = "select" | "hand";
export type SidebarView = "thumbnails" | "outline" | "comments";

export interface ViewState {
  zoom: number;
  fit: FitMode | null;
  rotation: Rotation;
  /** Zero-based page under the viewport center. */
  page: number;
  /** Where the viewport's top-left was, to restore it after remounting. */
  anchor?: Anchor;
  sidebarOpen: boolean;
  sidebarView: SidebarView;
  mode: Mode;
  tool: Tool;
}

export const DEFAULT_VIEW: ViewState = {
  zoom: 1,
  fit: "width",
  rotation: 0,
  page: 0,
  sidebarOpen: true,
  sidebarView: "thumbnails",
  mode: "read",
  tool: "select",
};

interface ViewsState {
  views: Record<string, ViewState>;
  init(tabId: string, initial?: Partial<ViewState>): void;
  patch(tabId: string, patch: Partial<ViewState>): void;
  remove(tabId: string): void;
}

export const useViews = create<ViewsState>()((set) => ({
  views: {},
  init(tabId, initial) {
    set((state) => ({ views: { ...state.views, [tabId]: { ...DEFAULT_VIEW, ...initial } } }));
  },
  patch(tabId, patch) {
    set((state) => {
      const current = state.views[tabId];
      if (!current) return state;
      const changed = (Object.keys(patch) as (keyof ViewState)[]).some(
        (key) => current[key] !== patch[key],
      );
      if (!changed) return state;
      return { views: { ...state.views, [tabId]: { ...current, ...patch } } };
    });
  },
  remove(tabId) {
    set((state) => {
      if (!(tabId in state.views)) return state;
      const views = { ...state.views };
      delete views[tabId];
      return { views };
    });
  },
}));

export function rotate(rotation: Rotation, direction: 1 | -1): Rotation {
  return (((rotation + direction * 90) % 360) + 360) % 360 as Rotation;
}
