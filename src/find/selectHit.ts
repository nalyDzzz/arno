// SPDX-License-Identifier: GPL-3.0-or-later
// Closing the find bar leaves the current hit selected as page text
// (DESIGN.md 2.5), so Ctrl+C copies it. The hit's marks show where it is on
// screen; the text layer under their start and end gives the selection.

/** Where a run of text starts and ends inside a mark, by view rotation. */
function ends(rect: DOMRect, rotation: number) {
  const midX = rect.left + rect.width / 2;
  const midY = rect.top + rect.height / 2;
  const inset = 1;
  switch (rotation) {
    case 90:
      return {
        start: [midX, rect.top + inset],
        end: [midX, rect.bottom - inset],
      } as const;
    case 180:
      return {
        start: [rect.right - inset, midY],
        end: [rect.left + inset, midY],
      } as const;
    case 270:
      return {
        start: [midX, rect.bottom - inset],
        end: [midX, rect.top + inset],
      } as const;
    default:
      return {
        start: [rect.left + inset, midY],
        end: [rect.right - inset, midY],
      } as const;
  }
}

function textCaret(x: number, y: number) {
  const position = document.caretPositionFromPoint?.(x, y);
  const node = position?.offsetNode;
  if (
    !node ||
    node.nodeType !== Node.TEXT_NODE ||
    !node.parentElement?.closest("[data-text-layer]")
  )
    return null;
  return position;
}

/** Selects the text under the current hit's marks in `viewer`. Returns whether it did. */
export function selectCurrentHit(viewer: HTMLElement): boolean {
  if (viewer.dataset.tool === "hand") return false;
  const marks = viewer.querySelectorAll<HTMLElement>("[data-find-current]");
  if (marks.length === 0) return false;
  const rotation = Number(viewer.dataset.rotation ?? 0);
  const first = ends(marks[0]!.getBoundingClientRect(), rotation).start;
  const last = ends(
    marks[marks.length - 1]!.getBoundingClientRect(),
    rotation,
  ).end;
  const start = textCaret(first[0], first[1]);
  const end = textCaret(last[0], last[1]);
  if (!start || !end) return false;
  window
    .getSelection()
    ?.setBaseAndExtent(
      start.offsetNode,
      start.offset,
      end.offsetNode,
      end.offset,
    );
  return true;
}
