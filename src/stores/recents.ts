// SPDX-License-Identifier: GPL-3.0-or-later
// Recently opened files, pinned files, and the last page and zoom per file.
import { create } from "zustand";
import { documentTitle, folderOf, pathKey } from "../lib/paths";
import type { Rotation } from "../viewer/layout";
import type { FitMode } from "../viewer/zoom";

export interface RecentFile {
  path: string;
  pageCount: number;
  /** Milliseconds since the epoch. */
  lastOpened: number;
  pinned: boolean;
  /** Small first-page image as a data URL. */
  thumb?: string;
  lastPage?: number;
  zoom?: number;
  fit?: FitMode | null;
  rotation?: Rotation;
}

/** Unpinned files kept; pinned files are always kept. */
export const MAX_RECENT = 30;

interface RecentsState {
  files: RecentFile[];
  /** pathKey -> true for files that were not found. */
  missing: Record<string, true>;
  recordOpen(path: string, pageCount: number, now?: number): void;
  setView(path: string, view: Pick<RecentFile, "lastPage" | "zoom" | "fit" | "rotation">): void;
  setThumb(path: string, thumb: string): void;
  togglePin(path: string): void;
  remove(path: string): void;
  setMissing(path: string, missing: boolean): void;
  hydrate(saved: unknown): void;
}

function trim(files: RecentFile[]) {
  let unpinned = 0;
  return files.filter((file) => file.pinned || ++unpinned <= MAX_RECENT);
}

export function sanitizeRecents(saved: unknown): RecentFile[] {
  if (!Array.isArray(saved)) return [];
  const files: RecentFile[] = [];
  const seen = new Set<string>();
  for (const item of saved) {
    if (!item || typeof item !== "object") continue;
    const file = item as Partial<RecentFile>;
    if (typeof file.path !== "string" || !file.path) continue;
    const key = pathKey(file.path);
    if (seen.has(key)) continue;
    seen.add(key);
    files.push({
      path: file.path,
      pageCount: typeof file.pageCount === "number" ? file.pageCount : 0,
      lastOpened: typeof file.lastOpened === "number" ? file.lastOpened : 0,
      pinned: file.pinned === true,
      thumb:
        typeof file.thumb === "string" && file.thumb.startsWith("data:image/")
          ? file.thumb
          : undefined,
      lastPage: typeof file.lastPage === "number" ? file.lastPage : undefined,
      zoom: typeof file.zoom === "number" ? file.zoom : undefined,
      fit: file.fit === "width" || file.fit === "page" ? file.fit : null,
      rotation: [0, 90, 180, 270].includes(file.rotation as number)
        ? (file.rotation as Rotation)
        : undefined,
    });
  }
  return trim(files.sort((a, b) => b.lastOpened - a.lastOpened));
}

export const useRecents = create<RecentsState>()((set) => {
  const edit = (path: string, change: (file: RecentFile) => RecentFile) =>
    set((state) => {
      const key = pathKey(path);
      let changed = false;
      const files = state.files.map((file) => {
        if (pathKey(file.path) !== key) return file;
        changed = true;
        return change(file);
      });
      return changed ? { files } : state;
    });

  return {
    files: [],
    missing: {},
    recordOpen(path, pageCount, now = Date.now()) {
      set((state) => {
        const key = pathKey(path);
        const existing = state.files.find((file) => pathKey(file.path) === key);
        const file: RecentFile = { ...existing, path, pageCount, lastOpened: now, pinned: existing?.pinned ?? false };
        const missing = { ...state.missing };
        delete missing[key];
        return {
          files: trim([file, ...state.files.filter((f) => pathKey(f.path) !== key)]),
          missing,
        };
      });
    },
    setView(path, view) {
      edit(path, (file) => ({ ...file, ...view }));
    },
    setThumb(path, thumb) {
      edit(path, (file) => ({ ...file, thumb }));
    },
    togglePin(path) {
      edit(path, (file) => ({ ...file, pinned: !file.pinned }));
    },
    remove(path) {
      const key = pathKey(path);
      set((state) => ({ files: state.files.filter((file) => pathKey(file.path) !== key) }));
    },
    setMissing(path, missing) {
      set((state) => {
        const key = pathKey(path);
        if (Boolean(state.missing[key]) === missing) return state;
        const next = { ...state.missing };
        if (missing) next[key] = true;
        else delete next[key];
        return { missing: next };
      });
    },
    hydrate(saved) {
      set({ files: sanitizeRecents(saved) });
    },
  };
});

export function findRecent(files: RecentFile[], path: string) {
  const key = pathKey(path);
  return files.find((file) => pathKey(file.path) === key);
}

/** Pinned and recent groups, newest first, filtered by name or folder. */
export function groupRecents(files: RecentFile[], filter: string) {
  const needle = filter.trim().toLowerCase();
  const matches = needle
    ? files.filter(
        (file) =>
          documentTitle(file.path).toLowerCase().includes(needle) ||
          folderOf(file.path).toLowerCase().includes(needle),
      )
    : files;
  const sorted = [...matches].sort((a, b) => b.lastOpened - a.lastOpened);
  return {
    pinned: sorted.filter((file) => file.pinned),
    recent: sorted.filter((file) => !file.pinned),
  };
}

const DAY = 24 * 60 * 60 * 1000;

/** "Today, 09:41", "Yesterday", "Monday" up to a week back, then "12 Dec 2026". */
export function formatOpened(when: number, now = Date.now(), locale?: string) {
  const date = new Date(when);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const startOfDay = new Date(date);
  startOfDay.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - startOfDay.getTime()) / DAY);
  if (days <= 0) {
    const time = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
    return `Today, ${time}`;
  }
  if (days === 1) return "Yesterday";
  if (days < 7) return date.toLocaleDateString(locale, { weekday: "long" });
  return date.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
}
