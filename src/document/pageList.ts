// SPDX-License-Identifier: GPL-3.0-or-later
// How a document's page list changed (ARCHITECTURE "IPC contract (phase 3:
// organize)"). Organize edits, and undo and redo of them, return the whole
// new list with stable page ids. Everything the UI keys by page index (the
// current page, scroll anchors, caches, history, selections) follows its page
// through the change with these pure functions.
import type { PageInfo } from "../lib/api/types";

export interface PageListChange {
  before: readonly PageInfo[];
  after: readonly PageInfo[];
  /** New index of each old page, or -1 when it was removed. */
  toNew: Int32Array;
  /** Old index of each new page, or -1 when it is new (inserted, duplicated). */
  toOld: Int32Array;
  /**
   * Pages whose content changed although their id stayed (rotation), with
   * the clockwise turn in degrees when it is known.
   */
  changed: ReadonlyMap<string, number | undefined>;
}

export function diffPageLists(
  before: readonly PageInfo[],
  after: readonly PageInfo[],
  changed: ReadonlyMap<string, number | undefined> = new Map(),
): PageListChange {
  const newIndex = new Map<string, number>();
  after.forEach((page, index) => newIndex.set(page.id, index));
  const toNew = new Int32Array(before.length).fill(-1);
  const toOld = new Int32Array(after.length).fill(-1);
  before.forEach((page, index) => {
    const target = newIndex.get(page.id);
    if (target === undefined) return;
    toNew[index] = target;
    toOld[target] = index;
  });
  return { before, after, toNew, toOld, changed };
}

/** True when nothing keyed by page index needs to move. */
export function isIdentity(change: PageListChange) {
  if (change.before.length !== change.after.length || change.changed.size > 0) return false;
  for (let i = 0; i < change.toNew.length; i++) if (change.toNew[i] !== i) return false;
  return true;
}

/**
 * Where a reader who was on `oldIndex` should be now: the same page if it is
 * still there, else the page that followed it (or, at the end, the one before
 * it), so deleting the current page lands on its neighbor.
 */
export function followPage(change: PageListChange, oldIndex: number): number {
  const last = change.after.length - 1;
  if (last < 0) return 0;
  const count = change.before.length;
  const start = Math.min(Math.max(0, oldIndex), count - 1);
  if (start < 0) return 0;
  const same = change.toNew[start]!;
  if (same >= 0) return same;
  for (let i = start + 1; i < count; i++) {
    const next = change.toNew[i]!;
    if (next >= 0) return next;
  }
  for (let i = start - 1; i >= 0; i--) {
    const previous = change.toNew[i]!;
    if (previous >= 0) return Math.min(previous + 1, last);
  }
  return Math.min(start, last);
}

/** The new index of an old page, or undefined when it was removed. */
export function newIndexOf(change: PageListChange, oldIndex: number): number | undefined {
  const index = change.toNew[oldIndex];
  return index === undefined || index < 0 ? undefined : index;
}

/**
 * New indices that now show a different page than before, or the same page
 * with new content: their per-index data (annotation lists, comments) must
 * be read again. Pages that kept their index and content are left out.
 */
export function movedIndices(change: PageListChange): number[] {
  const moved: number[] = [];
  for (let index = 0; index < change.after.length; index++) {
    const old = change.toOld[index]!;
    const id = change.after[index]!.id;
    if (old !== index || change.changed.has(id)) moved.push(index);
  }
  return moved;
}

/** Ids that are new in `after`, in document order (inserted or duplicated pages). */
export function addedIds(change: PageListChange): string[] {
  const added: string[] = [];
  for (let index = 0; index < change.after.length; index++) {
    if (change.toOld[index]! < 0) added.push(change.after[index]!.id);
  }
  return added;
}

export interface AnchorLike {
  page: number;
  fx: number;
  fy: number;
}

/**
 * A scroll anchor on the same page after the change. When its page is gone,
 * the anchor moves to the top of the page that took its place.
 */
export function remapAnchor<A extends AnchorLike>(change: PageListChange, anchor: A): A {
  const same = newIndexOf(change, anchor.page);
  if (same !== undefined) {
    const turn = change.changed.get(change.after[same]!.id);
    if (turn === undefined || turn % 180 === 0) return { ...anchor, page: same };
    // A quarter turn swaps the page's sides; keep the position in the page
    // only roughly, by staying near its top.
    return { ...anchor, page: same, fy: Math.min(Math.max(anchor.fy, 0), 0.25) };
  }
  return { ...anchor, page: followPage(change, anchor.page), fy: Math.min(anchor.fy, 0) };
}

/**
 * The page list of an open document with ids. The engine always assigns
 * them (OpenedDocument); a missing one, which only older test data has,
 * stands for its index.
 */
export function withIds(pages: readonly (Omit<PageInfo, "id"> & { id?: string })[]): PageInfo[] {
  return pages.map((page, index) => (page.id === undefined ? { ...page, id: `#${index}` } : (page as PageInfo)));
}

/** Old pages by id, for looking up what a page was before the change. */
export function pagesById(pages: readonly PageInfo[]) {
  const byId = new Map<string, number>();
  pages.forEach((page, index) => byId.set(page.id, index));
  return byId;
}

/**
 * Pages that changed shape: a quarter turn swaps width and height. Used to
 * tell which pages an undo or redo of an unknown rotation turned.
 */
export function reshapedIds(change: PageListChange): string[] {
  const ids: string[] = [];
  for (let index = 0; index < change.after.length; index++) {
    const old = change.toOld[index]!;
    if (old < 0) continue;
    const a = change.before[old]!;
    const b = change.after[index]!;
    if (Math.abs(a.width - b.width) > 0.01 || Math.abs(a.height - b.height) > 0.01) ids.push(b.id);
  }
  return ids;
}
