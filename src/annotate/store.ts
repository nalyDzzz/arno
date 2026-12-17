// SPDX-License-Identifier: GPL-3.0-or-later
// Annotate mode state: the tool and selection per tab, the text being edited,
// and the style of each tool (saved between sessions, so the highlighter
// keeps its last color).
import { create } from "zustand";
import type { DocId, Point } from "../lib/api/types";
import { DEFAULT_STYLES, sanitizeStyles, type AnnotTool, type StyledTool, type ToolStyle } from "./tools";

export interface AnnotationRef {
  page: number;
  id: string;
}

/** Text being typed on the page: a new note or text box, or an existing one. */
export interface Editing {
  kind: "note" | "textbox";
  page: number;
  /** Where a new one goes, in page points. */
  at: Point;
  /** Set when editing an annotation that exists. */
  id?: string;
}

export interface TabAnnotate {
  tool: AnnotTool;
  selected: AnnotationRef | null;
  editing: Editing | null;
  /** The properties popover is open for the selection. */
  properties: boolean;
}

const EMPTY: TabAnnotate = { tool: "select", selected: null, editing: null, properties: false };

interface AnnotateState {
  tabs: Record<string, TabAnnotate>;
  styles: Record<StyledTool, ToolStyle>;
  /** The saved signature the Signature tool places. */
  signatureId: string | null;
  /** Annotations the engine refused to restyle: `${docId}|${id}`. */
  locked: Record<string, true>;
  setTool(tabId: string, tool: AnnotTool): void;
  select(tabId: string, selected: AnnotationRef | null, properties?: boolean): void;
  setEditing(tabId: string, editing: Editing | null): void;
  setProperties(tabId: string, open: boolean): void;
  setStyle(tool: StyledTool, patch: Partial<ToolStyle>): void;
  setSignature(id: string | null): void;
  markLocked(docId: DocId, id: string): void;
  forgetTab(tabId: string): void;
  hydrate(saved: unknown): void;
}

export const useAnnotate = create<AnnotateState>()((set) => {
  const patchTab = (tabId: string, patch: Partial<TabAnnotate>) =>
    set((state) => {
      const current = state.tabs[tabId] ?? EMPTY;
      const changed = (Object.keys(patch) as (keyof TabAnnotate)[]).some((key) => current[key] !== patch[key]);
      if (!changed) return state;
      return { tabs: { ...state.tabs, [tabId]: { ...current, ...patch } } };
    });
  return {
    tabs: {},
    styles: DEFAULT_STYLES,
    signatureId: null,
    locked: {},
    setTool: (tabId, tool) => patchTab(tabId, { tool, selected: null, editing: null, properties: false }),
    select: (tabId, selected, properties = false) =>
      patchTab(tabId, { selected, properties: selected ? properties : false }),
    setEditing: (tabId, editing) => patchTab(tabId, { editing }),
    setProperties: (tabId, properties) => patchTab(tabId, { properties }),
    setStyle: (tool, patch) =>
      set((state) => ({ styles: { ...state.styles, [tool]: { ...state.styles[tool], ...patch } } })),
    setSignature: (signatureId) => set({ signatureId }),
    markLocked: (docId, id) =>
      set((state) => (state.locked[`${docId}|${id}`] ? state : { locked: { ...state.locked, [`${docId}|${id}`]: true } })),
    forgetTab: (tabId) =>
      set((state) => {
        if (!(tabId in state.tabs)) return state;
        const tabs = { ...state.tabs };
        delete tabs[tabId];
        return { tabs };
      }),
    hydrate: (saved) => {
      const value = (saved && typeof saved === "object" ? saved : {}) as { styles?: unknown; signatureId?: unknown };
      set({
        styles: sanitizeStyles(value.styles),
        signatureId: typeof value.signatureId === "string" ? value.signatureId : null,
      });
    },
  };
});

export function annotateFor(tabId: string): TabAnnotate {
  return useAnnotate.getState().tabs[tabId] ?? EMPTY;
}

export function useTabAnnotate(tabId: string): TabAnnotate {
  return useAnnotate((state) => state.tabs[tabId] ?? EMPTY);
}

export function isLocked(docId: DocId, id: string) {
  return Boolean(useAnnotate.getState().locked[`${docId}|${id}`]);
}

/** What is saved between sessions. */
export function annotateSnapshot(state: Pick<AnnotateState, "styles" | "signatureId">) {
  return { styles: state.styles, signatureId: state.signatureId };
}
