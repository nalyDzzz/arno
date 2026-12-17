// SPDX-License-Identifier: GPL-3.0-or-later
// Page selection in the Organize grid (DESIGN.md 2.12): click selects one
// page, Ctrl+click toggles, Shift+click selects a range from the anchor,
// Ctrl+A selects all. Pages are named by their stable ids, so a selection
// survives moves, undo and redo. Pure, so it can be tested.

export interface GridSelection {
  /** Selected page ids. */
  readonly selected: ReadonlySet<string>;
  /** Where Shift ranges start. */
  readonly anchor: string | null;
  /** The page with the roving tab stop. */
  readonly focus: string | null;
}

export const EMPTY_SELECTION: GridSelection = { selected: new Set(), anchor: null, focus: null };

export interface Modifiers {
  ctrl?: boolean;
  shift?: boolean;
}

function range(ids: readonly string[], from: number, to: number) {
  const [a, b] = from <= to ? [from, to] : [to, from];
  return ids.slice(a, b + 1);
}

/** A click (or Space) on the page at `index`. */
export function clickSelect(
  selection: GridSelection,
  ids: readonly string[],
  index: number,
  { ctrl = false, shift = false }: Modifiers = {},
): GridSelection {
  const id = ids[index];
  if (id === undefined) return selection;
  if (shift) {
    const anchorIndex = selection.anchor ? ids.indexOf(selection.anchor) : -1;
    const from = anchorIndex >= 0 ? anchorIndex : index;
    const selected = new Set(ctrl ? selection.selected : []);
    for (const item of range(ids, from, index)) selected.add(item);
    return { selected, anchor: ids[from]!, focus: id };
  }
  if (ctrl) {
    const selected = new Set(selection.selected);
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    return { selected, anchor: id, focus: id };
  }
  return { selected: new Set([id]), anchor: id, focus: id };
}

export function selectAll(selection: GridSelection, ids: readonly string[]): GridSelection {
  return { selected: new Set(ids), anchor: selection.anchor ?? ids[0] ?? null, focus: selection.focus ?? ids[0] ?? null };
}

export function selectIds(ids: readonly string[], focus = ids[ids.length - 1] ?? null): GridSelection {
  return { selected: new Set(ids), anchor: ids[0] ?? null, focus };
}

/**
 * Arrow keys and friends. A plain move selects the page it lands on, Shift
 * extends from the anchor, and "focus" (Ctrl) only moves the tab stop.
 */
export function moveTo(
  selection: GridSelection,
  ids: readonly string[],
  index: number,
  mode: "select" | "extend" | "focus",
): GridSelection {
  const id = ids[index];
  if (id === undefined) return selection;
  if (mode === "focus") return { ...selection, focus: id };
  if (mode === "extend") return clickSelect(selection, ids, index, { shift: true });
  return { selected: new Set([id]), anchor: id, focus: id };
}

/** Ctrl+Space: toggles the focused page. */
export function toggleFocused(selection: GridSelection, ids: readonly string[]): GridSelection {
  const index = selection.focus ? ids.indexOf(selection.focus) : -1;
  return index < 0 ? selection : clickSelect(selection, ids, index, { ctrl: true });
}

/** Selected pages as indices, in document order. */
export function selectedIndices(selection: GridSelection, ids: readonly string[]): number[] {
  if (selection.selected.size === 0) return [];
  const indices: number[] = [];
  ids.forEach((id, index) => {
    if (selection.selected.has(id)) indices.push(index);
  });
  return indices;
}

/**
 * The selection after the page list changed: gone pages drop out; a gone
 * focus moves to `fallbackFocus` (the page that took its place).
 */
export function pruneSelection(
  selection: GridSelection,
  ids: readonly string[],
  fallbackFocus: string | null,
): GridSelection {
  const present = new Set(ids);
  const selected = new Set([...selection.selected].filter((id) => present.has(id)));
  const keep = (id: string | null) => (id && present.has(id) ? id : null);
  const unchanged =
    selected.size === selection.selected.size &&
    keep(selection.anchor) === selection.anchor &&
    keep(selection.focus) === selection.focus;
  if (unchanged) return selection;
  return { selected, anchor: keep(selection.anchor), focus: keep(selection.focus) ?? fallbackFocus };
}

/** Where an arrow, Home, End or page key moves focus in a grid of `columns`. */
export function keyTarget(
  key: string,
  index: number,
  count: number,
  columns: number,
  rowsPerScreen: number,
  ctrl = false,
): number | null {
  if (count === 0) return null;
  const last = count - 1;
  const clamp = (value: number) => Math.min(Math.max(0, value), last);
  switch (key) {
    case "ArrowLeft":
      return clamp(index - 1);
    case "ArrowRight":
      return clamp(index + 1);
    case "ArrowUp":
      return index - columns >= 0 ? index - columns : index;
    case "ArrowDown":
      return index + columns <= last ? index + columns : index;
    case "Home":
      return ctrl ? 0 : index - (index % columns);
    case "End":
      return ctrl ? last : clamp(index - (index % columns) + columns - 1);
    case "PageUp":
      return clamp(index - columns * Math.max(1, rowsPerScreen));
    case "PageDown": {
      const target = index + columns * Math.max(1, rowsPerScreen);
      return target > last ? last : target;
    }
    default:
      return null;
  }
}

/**
 * Ctrl+Left / Ctrl+Right (DESIGN.md 3): moves the selected pages one place,
 * as a block. Returns the engine's move target (the index after removing
 * the selected pages), or null when they can't move further.
 */
export function stepMoveTarget(indices: readonly number[], count: number, direction: 1 | -1): number | null {
  if (indices.length === 0 || indices.length >= count) return null;
  const first = indices[0]!;
  // Unselected pages before the first selected one: the block's place
  // among the pages that stay.
  const place = first;
  const contiguous = indices[indices.length - 1]! - first === indices.length - 1;
  const target = place + direction;
  const max = count - indices.length;
  if (target < 0 || target > max) {
    // A scattered selection gathers in place even at the edge.
    return contiguous ? null : Math.min(Math.max(0, place), max);
  }
  return target;
}

/**
 * The engine's move target for dropping the selected pages at `insertion`
 * (a gap index in the current list, 0..count), or null when the drop
 * leaves everything where it is.
 */
export function dropMoveTarget(indices: readonly number[], insertion: number): number | null {
  if (indices.length === 0) return null;
  const before = indices.filter((index) => index < insertion).length;
  const target = insertion - before;
  const contiguous = indices[indices.length - 1]! - indices[0]! === indices.length - 1;
  if (contiguous && target === indices[0]) return null;
  return target;
}
