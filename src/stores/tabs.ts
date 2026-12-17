// SPDX-License-Identifier: GPL-3.0-or-later
// Tabs and the documents they hold. Opening, password retries, closing and
// tab order live here; per-tab view state lives in the views store.
import { create } from "zustand";
import { closeDocument, openDocument } from "../lib/api";
import type { AppError, DocumentInfo, PageInfo } from "../lib/api/types";
import { documentTitle, pathKey } from "../lib/paths";

export type TabStatus = "opening" | "password" | "ready" | "error";

export interface StartTab {
  id: string;
  kind: "start";
}

/** A copy Recto kept of unsaved changes (ARCHITECTURE: recovery). */
export interface RecoveredInfo {
  /** The recovery file in app data, which this tab has open. */
  recoveryPath: string;
  /** Where the document came from, when Recto knows it. */
  originalPath?: string;
}

export interface DocTab {
  id: string;
  kind: "doc";
  path: string;
  title: string;
  status: TabStatus;
  doc?: DocumentInfo;
  error?: AppError;
  /** The last password was wrong. */
  passwordError?: boolean;
  /** A password is being checked. */
  unlocking?: boolean;
  /** Opened from a recovery copy: "Recovered — save to keep". */
  recovered?: RecoveredInfo;
}

export type Tab = StartTab | DocTab;

export interface TabsState {
  tabs: Tab[];
  activeId: string;
  /** Paths of closed documents, most recent last, for Ctrl+Shift+T. */
  closed: string[];
  openPaths(paths: string[]): void;
  /** Opens a recovery copy in a new tab, titled after its original. */
  openRecovered(info: RecoveredInfo, title: string): void;
  load(id: string, password?: string): Promise<void>;
  /**
   * Closes a tab at once. The engine refuses to close a document with
   * unsaved changes unless forced; user actions go through the close prompt
   * (document/closing.ts) instead. Resolves once the engine let go of the file.
   */
  closeTab(id: string, force?: boolean): Promise<void>;
  /** The open file moved (Save as): new path, name and size. */
  updateDoc(id: string, patch: Pick<DocumentInfo, "path" | "fileName" | "fileSize">): void;
  /** Pages were added, removed, moved or turned (ARCHITECTURE "IPC contract (phase 3)"). */
  setPages(docId: string, pages: PageInfo[]): void;
  newStartTab(): void;
  activate(id: string): void;
  activateIndex(index: number): void;
  activateLast(): void;
  cycle(delta: 1 | -1): void;
  reopenClosed(): void;
  moveTab(id: string, toIndex: number): void;
  /**
   * The engine no longer knows `docId` (it closed it after a webview reload
   * or discarded it after an internal failure). Its tab reopens the file and
   * keeps its view; a tab that keeps losing its document shows an error.
   */
  recoverDocument(docId: string): void;
}

/** A tab that loses its document again this soon after reopening stops retrying. */
export const RECOVERY_COOLDOWN_MS = 10_000;

let counter = 0;
const nextId = () => `t${++counter}`;

/** Called when a document opens, so recents and view state can follow. */
type OpenedListener = (tab: DocTab, doc: DocumentInfo) => void;
type ClosedListener = (tab: Tab) => void;
type LostListener = (tab: DocTab, docId: string) => void;
const openedListeners = new Set<OpenedListener>();
const closedListeners = new Set<ClosedListener>();
const lostListeners = new Set<LostListener>();
const recoveredAt = new Map<string, number>();

/** Called when a tab's document is gone from the engine, before it reopens. */
export function onDocumentLost(listener: LostListener) {
  lostListeners.add(listener);
  return () => lostListeners.delete(listener);
}

export function onDocumentOpened(listener: OpenedListener) {
  openedListeners.add(listener);
  return () => openedListeners.delete(listener);
}

export function onTabClosed(listener: ClosedListener) {
  closedListeners.add(listener);
  return () => closedListeners.delete(listener);
}

function describe(error: unknown): AppError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    return error as AppError;
  }
  return { code: "internal", message: String(error) };
}

const firstStart = (): StartTab => ({ id: nextId(), kind: "start" });

export const useTabs = create<TabsState>()((set, get) => {
  const initial = firstStart();

  const update = (id: string, patch: Partial<DocTab>) =>
    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === id && tab.kind === "doc" ? { ...tab, ...patch } : tab,
      ),
    }));

  const find = (id: string) => get().tabs.find((tab) => tab.id === id);

  return {
    tabs: [initial],
    activeId: initial.id,
    closed: [],

    openPaths(paths) {
      const seen = new Set<string>();
      let firstActivated: string | undefined;
      const created: string[] = [];
      set((state) => {
        const tabs = [...state.tabs];
        let activeId = state.activeId;
        for (const path of paths) {
          const key = pathKey(path);
          if (seen.has(key)) continue;
          seen.add(key);
          const existing = tabs.find((tab) => tab.kind === "doc" && pathKey(tab.path) === key);
          if (existing) {
            firstActivated ??= existing.id;
            continue;
          }
          const tab: DocTab = {
            id: nextId(),
            kind: "doc",
            path,
            title: documentTitle(path),
            status: "opening",
          };
          created.push(tab.id);
          firstActivated ??= tab.id;
          // Opening from a Start tab replaces it, like navigating in a browser.
          const activeIndex = tabs.findIndex((t) => t.id === activeId);
          const active = tabs[activeIndex];
          if (active?.kind === "start" && created.length === 1) {
            tabs[activeIndex] = tab;
          } else {
            tabs.push(tab);
          }
          activeId = tab.id;
        }
        return { tabs, activeId: firstActivated ?? activeId };
      });
      for (const id of created) void get().load(id);
    },

    openRecovered(info, title) {
      const existing = get().tabs.find(
        (tab) => tab.kind === "doc" && pathKey(tab.path) === pathKey(info.recoveryPath),
      );
      if (existing) {
        set({ activeId: existing.id });
        return;
      }
      const tab: DocTab = {
        id: nextId(),
        kind: "doc",
        path: info.recoveryPath,
        title,
        status: "opening",
        recovered: info,
      };
      set((state) => {
        const tabs = [...state.tabs];
        const activeIndex = tabs.findIndex((t) => t.id === state.activeId);
        if (tabs[activeIndex]?.kind === "start") tabs[activeIndex] = tab;
        else tabs.push(tab);
        return { tabs, activeId: tab.id };
      });
      void get().load(tab.id);
    },

    updateDoc(id, patch) {
      set((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.id === id && tab.kind === "doc"
            ? {
                ...tab,
                path: patch.path,
                title: documentTitle(patch.path),
                recovered: undefined,
                doc: tab.doc && { ...tab.doc, ...patch },
              }
            : tab,
        ),
      }));
    },

    setPages(docId, pages) {
      set((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.kind === "doc" && tab.doc?.docId === docId
            ? { ...tab, doc: { ...tab.doc, pages, pageCount: pages.length } }
            : tab,
        ),
      }));
    },

    async load(id, password) {
      const tab = find(id);
      if (!tab || tab.kind !== "doc") return;
      if (tab.status === "password" && password !== undefined) update(id, { unlocking: true });
      else update(id, { status: "opening", error: undefined, passwordError: false });
      try {
        const doc = await openDocument(tab.path, password);
        const current = find(id);
        if (!current || current.kind !== "doc") {
          // Closed while opening.
          void closeDocument(doc.docId).catch(() => {});
          return;
        }
        update(id, {
          status: "ready",
          doc,
          error: undefined,
          passwordError: false,
          unlocking: false,
        });
        const opened = find(id) as DocTab;
        openedListeners.forEach((listener) => listener(opened, doc));
      } catch (reason) {
        if (!find(id)) return;
        const error = describe(reason);
        if (error.code === "passwordRequired" || error.code === "invalidPassword") {
          update(id, {
            status: "password",
            passwordError: error.code === "invalidPassword",
            unlocking: false,
          });
        } else {
          update(id, { status: "error", error, unlocking: false });
        }
      }
    },

    closeTab(id, force = false) {
      const state = get();
      const index = state.tabs.findIndex((tab) => tab.id === id);
      if (index < 0) return Promise.resolve();
      const tab = state.tabs[index]!;
      const closing =
        tab.kind === "doc" && tab.doc
          ? closeDocument(tab.doc.docId, force).catch(() => {})
          : Promise.resolve();
      let tabs = state.tabs.filter((t) => t.id !== id);
      let activeId = state.activeId;
      if (tabs.length === 0) {
        const start = firstStart();
        tabs = [start];
        activeId = start.id;
      } else if (activeId === id) {
        activeId = (tabs[index] ?? tabs[index - 1]!).id;
      }
      set({
        tabs,
        activeId,
        closed:
          tab.kind === "doc" && !tab.recovered ? [...state.closed, tab.path].slice(-20) : state.closed,
      });
      closedListeners.forEach((listener) => listener(tab));
      return closing;
    },

    newStartTab() {
      const start = firstStart();
      set((state) => ({ tabs: [...state.tabs, start], activeId: start.id }));
    },

    activate(id) {
      if (find(id)) set({ activeId: id });
    },

    activateIndex(index) {
      const tab = get().tabs[index];
      if (tab) set({ activeId: tab.id });
    },

    activateLast() {
      const tabs = get().tabs;
      set({ activeId: tabs[tabs.length - 1]!.id });
    },

    cycle(delta) {
      const { tabs, activeId } = get();
      const index = tabs.findIndex((tab) => tab.id === activeId);
      const next = (index + delta + tabs.length) % tabs.length;
      set({ activeId: tabs[next]!.id });
    },

    reopenClosed() {
      const closed = [...get().closed];
      const path = closed.pop();
      if (!path) return;
      set({ closed });
      get().openPaths([path]);
    },

    recoverDocument(docId) {
      const tab = get().tabs.find(
        (item): item is DocTab =>
          item.kind === "doc" && item.status === "ready" && item.doc?.docId === docId,
      );
      if (!tab) return;
      const now = Date.now();
      const last = recoveredAt.get(tab.id);
      lostListeners.forEach((listener) => listener(tab, docId));
      if (last !== undefined && now - last < RECOVERY_COOLDOWN_MS) {
        update(tab.id, {
          status: "error",
          doc: undefined,
          error: {
            code: "internal",
            message: "Recto stopped working on this file twice in a row.",
          },
        });
        return;
      }
      recoveredAt.set(tab.id, now);
      update(tab.id, { doc: undefined });
      void get().load(tab.id);
    },

    moveTab(id, toIndex) {
      set((state) => {
        const from = state.tabs.findIndex((tab) => tab.id === id);
        if (from < 0) return state;
        const tabs = [...state.tabs];
        const [tab] = tabs.splice(from, 1);
        tabs.splice(Math.max(0, Math.min(toIndex, tabs.length)), 0, tab!);
        return { tabs };
      });
    },
  };
});

export function activeTab(state: Pick<TabsState, "tabs" | "activeId">) {
  return state.tabs.find((tab) => tab.id === state.activeId);
}
