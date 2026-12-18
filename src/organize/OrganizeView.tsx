// SPDX-License-Identifier: GPL-3.0-or-later
// The Organize page grid (DESIGN.md 2.12): a virtualized ARIA grid of page
// thumbnails with a roving tab stop. Click, Ctrl and Shift select; dragging
// a selection moves it; pages slide to their new places (FLIP) and turn when
// rotated. Tiles are keyed by page id, so a page keeps its element (and its
// focus) when the page list changes.
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import { Check, FileWarning, RotateCcw, RotateCw, Trash2 } from "lucide-react";
import { handleDocumentError } from "../app/documentErrors";
import { focusQuietly } from "../app/focus";
import { Icon, IconButton, cx } from "../components/controls";
import { openContextMenu } from "../components/ContextMenu";
import type { MenuEntry } from "../components/Menu";
import { withIds } from "../document/pageList";
import type { DocumentInfo, PageInfo } from "../lib/api/types";
import { pageRevision, useEdits } from "../stores/edits";
import type { ViewState } from "../stores/views";
import { isPageBroken, useBrokenPages } from "../viewer/brokenPages";
import { ThumbRenderer } from "../viewer/renderers";
import { useDevicePixelRatio } from "../viewer/useDevicePixelRatio";
import {
  deletePages,
  duplicatePages,
  insertBlankPage,
  movePages,
  rotatePages,
  selectedPages,
  stepPages,
} from "./actions";
import {
  PAD_TOP,
  cellAt,
  clampSize,
  computeGrid,
  insertionAt,
  insertionBar,
  rowAt,
  rowHeight,
  rowsPerScreen,
  scrollToShow,
  visibleIndices,
  type Cell,
  type GridLayout,
} from "./gridLayout";
import { extractPages } from "./jobs";
import { organizeBlock, toolTip } from "./permissions";
import {
  clickSelect,
  dropMoveTarget,
  keyTarget,
  moveTo,
  selectIds,
  selectedIndices,
  toggleFocused,
  type GridSelection,
} from "./selection";
import { goToPage } from "./navigation";
import { docTab, selectionFor, useOrganize, useSelection } from "./store";
import styles from "./Organize.module.css";

const OVERSCAN = 640;
const DRAG_THRESHOLD = 5;
/** Auto-scroll band at the top and bottom while dragging. */
const EDGE = 56;
const MOTION = { duration: 250, easing: "cubic-bezier(0.2, 0, 0, 1)" };

function reducedMotion() {
  return matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface TileProps {
  id: string;
  index: number;
  label: string;
  cell: Cell;
  count: number;
  column: number;
  selected: boolean;
  tabStop: boolean;
  dragging: boolean;
  broken: boolean;
  blocked: string | null;
  renderer: ThumbRenderer;
  onPill: (action: "left" | "right" | "delete", index: number) => void;
}

const Tile = memo(function Tile({
  id,
  index,
  label,
  cell,
  count,
  column,
  selected,
  tabStop,
  dragging,
  broken,
  blocked,
  renderer,
  onPill,
}: TileProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    renderer.attach(index, canvas.current!);
    return () => renderer.detach(index);
  }, [renderer, index]);
  const number = String(index + 1);
  const name = label === number ? `Page ${label}` : `Page ${label} (${number} of ${count})`;
  return (
    <div
      role="gridcell"
      data-id={id}
      data-index={index}
      aria-colindex={column + 1}
      aria-selected={selected}
      aria-label={broken ? `${name}, can't be shown` : name}
      tabIndex={tabStop ? 0 : -1}
      className={cx(styles.tile, selected && styles.selected, dragging && styles.dragging)}
      style={{ left: cell.x, width: cell.width, height: cell.height }}
    >
      <div
        data-box
        className={styles.box}
        style={{ left: cell.box.x, top: cell.box.y, width: cell.box.width, height: cell.box.height }}
      >
        <canvas
          ref={canvas}
          className={styles.canvas}
          style={{ width: cell.box.width, height: cell.box.height }}
        />
        {broken && (
          <span className={styles.broken}>
            <Icon icon={FileWarning} size={20} />
          </span>
        )}
      </div>
      <span className={styles.caption} style={{ top: cell.box.y + cell.box.height + 8 }}>
        {label}
      </span>
      {selected && (
        <span
          className={styles.badge}
          style={{ left: cell.box.x + cell.box.width - 14, top: cell.box.y - 6 }}
          aria-hidden="true"
        >
          <Check size={14} strokeWidth={3} absoluteStrokeWidth aria-hidden="true" />
        </span>
      )}
      <span
        className={styles.pill}
        style={{ top: cell.box.y + 8 }}
        onPointerDown={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <IconButton
          icon={RotateCcw}
          small
          label="Rotate left"
          tip={toolTip("Rotate left  Shift+R", blocked)}
          inert={Boolean(blocked)}
          tabIndex={-1}
          onClick={() => onPill("left", index)}
        />
        <IconButton
          icon={RotateCw}
          small
          label="Rotate right"
          tip={toolTip("Rotate right  R", blocked)}
          inert={Boolean(blocked)}
          tabIndex={-1}
          onClick={() => onPill("right", index)}
        />
        <IconButton
          icon={Trash2}
          small
          label="Delete page"
          tip={toolTip("Delete page  Delete", blocked)}
          inert={Boolean(blocked)}
          tabIndex={-1}
          onClick={() => onPill("delete", index)}
        />
      </span>
    </div>
  );
});

interface Drag {
  pointerId: number;
  /** The tile the pointer went down on. */
  index: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  active: boolean;
  /** Selected indices when the drag started. */
  pages: number[];
  ids: Set<string>;
  insertion: number;
  /** Plain press on a selected page: select only it if the pointer doesn't move. */
  narrowOnClick: boolean;
}

interface DragView {
  x: number;
  y: number;
  count: number;
  ids: Set<string>;
  bar: { x: number; y: number; height: number } | null;
  preview: { width: number; height: number; source: HTMLCanvasElement | null };
}

/** The selection's starting focus when the grid opens: the page being read. */
function initialSelection(selection: GridSelection, ids: readonly string[], page: number) {
  if (selection.focus && ids.includes(selection.focus)) return selection;
  const id = ids[Math.min(page, ids.length - 1)];
  if (!id) return selection;
  return selection.selected.size ? { ...selection, focus: id } : selectIds([id], id);
}

export function OrganizeView({ tabId, doc, view }: { tabId: string; doc: DocumentInfo; view: ViewState }) {
  const scroller = useRef<HTMLDivElement>(null);
  const dpr = useDevicePixelRatio();
  const size = useOrganize((state) => state.size);
  const selection = useSelection(tabId);
  const setSelection = useOrganize((state) => state.setSelection);
  const brokenFound = useBrokenPages((state) => state.byDoc[doc.docId]);
  const pages = useMemo(() => withIds(doc.pages), [doc.pages]);
  const ids = useMemo(() => pages.map((page) => page.id), [pages]);
  const indexOf = useMemo(() => new Map(ids.map((id, index) => [id, index])), [ids]);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const layout = useMemo(() => computeGrid(pages, box.width, size), [pages, box.width, size]);
  const [range, setRange] = useState<[number, number]>([0, -1]);
  const [drag, setDrag] = useState<DragView | null>(null);
  const dragState = useRef<Drag | null>(null);
  const blocked = organizeBlock(doc, "pages");
  const focusIndex = selection.focus ? (indexOf.get(selection.focus) ?? -1) : -1;

  // The latest values, for event handlers and callbacks made once.
  const live = useRef({ doc, layout, pages, ids, selection, size, box });
  useLayoutEffect(() => {
    live.current = { doc, layout, pages, ids, selection, size, box };
  });

  const renderer = useMemo(
    () =>
      new ThumbRenderer(doc.docId, {
        isBroken: (index) => {
          const current = docTab(tabId)?.doc;
          return current ? isPageBroken(current, index) : false;
        },
        onFailure: (index, error) => void handleDocumentError(doc.docId, error, index),
        revisionOf: (index) => pageRevision(doc.docId, index),
      }),
    [doc.docId, tabId],
  );
  useLayoutEffect(() => {
    renderer.resume();
    return () => renderer.dispose();
  }, [renderer]);

  // Starting selection and focus: the page being read.
  useLayoutEffect(() => {
    const current = selectionFor(tabId);
    const next = initialSelection(current, live.current.ids, view.page);
    if (next !== current) setSelection(tabId, next);
    // Only when the grid opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const { layout } = live.current;
    const top = element.scrollTop;
    const next = visibleIndices(layout, top - OVERSCAN, top + element.clientHeight + OVERSCAN);
    setRange((previous) => (previous[0] === next[0] && previous[1] === next[1] ? previous : next));
  }, []);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const update = () =>
      setBox((previous) =>
        previous.width === element.clientWidth && previous.height === element.clientHeight
          ? previous
          : { width: element.clientWidth, height: element.clientHeight },
      );
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Relayout: open at the current page; keep the top page in place when the
  // size or the window changes; let pages slide when the page list changes.
  const previous = useRef<{ layout: GridLayout; pages: readonly PageInfo[]; indexOf: Map<string, number> } | null>(
    null,
  );
  const topPage = useRef<{ index: number; offset: number } | null>(null);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || box.width === 0) return;
    const before = previous.current;
    if (!before) {
      const row = Math.floor(Math.max(0, focusIndex >= 0 ? focusIndex : view.page) / layout.columns);
      element.scrollTop = Math.max(0, (layout.rowTops[row] ?? 0) - PAD_TOP);
    } else if (before.pages !== pages) {
      animateChange(element, before, { layout, pages, indexOf }, tabId);
    } else if (before.layout !== layout && topPage.current) {
      const { index, offset } = topPage.current;
      const row = Math.floor(Math.min(index, layout.count - 1) / layout.columns);
      if (row >= 0) element.scrollTop = layout.rowTops[row]! + Math.min(offset, rowHeight(layout, row));
    }
    previous.current = { layout, pages, indexOf };
    measure();
    // focusIndex and view.page only matter for the first layout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, pages, indexOf, box.width, measure, tabId]);

  const onScroll = () => {
    const element = scroller.current;
    if (!element) return;
    const { layout } = live.current;
    const [first] = visibleIndices(layout, element.scrollTop, element.scrollTop + 1);
    const row = Math.floor(first / layout.columns);
    topPage.current = layout.count ? { index: first, offset: element.scrollTop - layout.rowTops[row]! } : null;
    measure();
  };

  // Render what is mounted, nearest the middle of the view first. An edit
  // that changes no page list (a stamp) still changes page revisions.
  const editVersion = useEdits((state) => state.docs[doc.docId]?.version ?? 0);
  useEffect(() => {
    const element = scroller.current;
    const middle = element
      ? visibleIndices(layout, element.scrollTop + element.clientHeight / 2, element.scrollTop + element.clientHeight / 2)[0]
      : 0;
    renderer.update({ pages, rotation: 0, range, boxWidth: size, dpr, focus: middle });
  }, [renderer, range, layout, pages, size, dpr, editVersion]);

  // Ctrl+wheel changes the thumbnail size.
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const { size } = live.current;
      const factor = Math.exp(-event.deltaY / (event.deltaMode === 1 ? 12 : 400));
      useOrganize.getState().setSize(clampSize(size * factor));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  // Focus follows the roving tab stop once its tile is mounted.
  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    const tile = scroller.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    if (tile) {
      tile.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
  });

  // Coming from Read mode with the keyboard: focus the grid.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) {
      const id = selectionFor(tabId).focus;
      if (id) pendingFocus.current = id;
      else focusQuietly(scroller.current);
    }
  }, [tabId]);

  const reveal = useCallback((index: number) => {
    const element = scroller.current;
    if (!element) return;
    const target = scrollToShow(live.current.layout, index, element.scrollTop, element.clientHeight);
    if (target !== null) {
      element.scrollTop = target;
      measure();
    }
  }, [measure]);

  const focusPage = useCallback(
    (next: GridSelection) => {
      setSelection(tabId, next);
      const index = next.focus ? live.current.ids.indexOf(next.focus) : -1;
      if (index >= 0) {
        pendingFocus.current = next.focus;
        reveal(index);
      }
    },
    [reveal, setSelection, tabId],
  );

  const onPill = useCallback(
    (action: "left" | "right" | "delete", index: number) => {
      if (action === "delete") void deletePages(tabId, [index]);
      else void rotatePages(tabId, action === "right" ? 1 : -1, [index]);
    },
    [tabId],
  );

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.altKey || event.metaKey) return;
    const { ids, layout, selection } = live.current;
    const current = selection.focus ? ids.indexOf(selection.focus) : -1;
    const index = current >= 0 ? current : 0;
    const handled = () => {
      event.preventDefault();
      event.stopPropagation();
    };
    if (event.ctrlKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      handled();
      if (!event.repeat || selectedPages(tabId).length) void stepPages(tabId, event.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    const viewport = scroller.current?.clientHeight ?? 600;
    const target = keyTarget(event.key, index, ids.length, layout.columns, rowsPerScreen(layout, viewport), event.ctrlKey);
    if (target !== null) {
      handled();
      // Ctrl with an arrow moves only the focus; Ctrl+Home and Ctrl+End mean
      // the whole grid and select like Home and End.
      const focusOnly = event.ctrlKey && event.key !== "Home" && event.key !== "End";
      const mode = event.shiftKey ? "extend" : focusOnly ? "focus" : "select";
      focusPage(current < 0 ? moveTo(selection, ids, 0, mode) : moveTo(selection, ids, target, mode));
      return;
    }
    if (event.key === " " && !event.shiftKey) {
      handled();
      focusPage(
        event.ctrlKey ? toggleFocused(selection, ids) : clickSelect(selection, ids, index, { shift: false }),
      );
    } else if (event.key === "Enter" && !event.ctrlKey && !event.shiftKey) {
      handled();
      if (current >= 0) goToPage(tabId, current);
    } else if (event.key === "Escape" && selection.selected.size) {
      handled();
      setSelection(tabId, { ...selection, selected: new Set() });
    }
  };

  // Pointer: select on press, drag past a few pixels to move.
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const tile = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
    const { ids, selection } = live.current;
    if (!tile) {
      // Empty space clears the selection; the scrollbar (the grid itself) doesn't.
      if (event.button === 0 && !event.ctrlKey && !event.shiftKey && event.target !== event.currentTarget) {
        setSelection(tabId, { ...selection, selected: new Set() });
      }
      return;
    }
    const index = Number(tile.dataset.index);
    const id = ids[index]!;
    if (event.button === 2) {
      if (!selection.selected.has(id)) setSelection(tabId, clickSelect(selection, ids, index));
      return;
    }
    if (event.button !== 0) return;
    const ctrl = event.ctrlKey || event.metaKey;
    // A plain press on a selected page keeps the selection, so it can be
    // dragged; without a drag it then selects only that page.
    const narrowOnClick = !ctrl && !event.shiftKey && selection.selected.has(id);
    const next =
      ctrl || event.shiftKey
        ? clickSelect(selection, ids, index, { ctrl, shift: event.shiftKey })
        : narrowOnClick
          ? { ...selection, focus: id, anchor: id }
          : clickSelect(selection, ids, index);
    setSelection(tabId, next);
    pendingFocus.current = id;
    if (ctrl && !next.selected.has(id)) return; // toggled off: nothing to drag
    const selected = selectedIndices(next, ids);
    dragState.current = {
      pointerId: event.pointerId,
      index,
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      active: false,
      pages: selected,
      ids: new Set(selected.map((page) => ids[page]!)),
      insertion: index,
      narrowOnClick,
    };
  };

  const updateDrag = useCallback(() => {
    const state = dragState.current;
    const element = scroller.current;
    if (!state?.active || !element) return;
    const { layout } = live.current;
    const rect = element.getBoundingClientRect();
    const x = state.x - rect.left + element.scrollLeft;
    const y = state.y - rect.top + element.scrollTop;
    state.insertion = insertionAt(layout, x, y);
    // The pointer's row decides which side of a row break the bar shows on.
    const pointerRow = rowAt(layout, y);
    const target = dropMoveTarget(state.pages, state.insertion);
    setDrag((previous) => ({
      x: state.x,
      y: state.y,
      count: state.pages.length,
      ids: state.ids,
      bar: target === null ? null : insertionBar(layout, state.insertion, pointerRow),
      preview: previous?.preview ?? dragPreview(element, state.index, live.current.layout, live.current.pages),
    }));
  }, []);

  // While dragging, the grid scrolls when the pointer nears its top or bottom.
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    let frame = 0;
    const tick = () => {
      const state = dragState.current;
      const element = scroller.current;
      if (state?.active && element) {
        const rect = element.getBoundingClientRect();
        const speed =
          state.y < rect.top + EDGE
            ? -Math.ceil((rect.top + EDGE - state.y) / 4)
            : state.y > rect.bottom - EDGE
              ? Math.ceil((state.y - (rect.bottom - EDGE)) / 4)
              : 0;
        if (speed !== 0) {
          element.scrollTop += speed;
          updateDrag();
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [dragging, updateDrag]);

  const endDrag = useCallback(() => {
    dragState.current = null;
    setDrag(null);
  }, []);

  const onPointerMove = (event: ReactPointerEvent) => {
    const state = dragState.current;
    if (!state || state.pointerId !== event.pointerId) return;
    state.x = event.clientX;
    state.y = event.clientY;
    if (!state.active) {
      if (Math.hypot(state.x - state.startX, state.y - state.startY) < DRAG_THRESHOLD) return;
      if (blocked) {
        dragState.current = null;
        return;
      }
      state.active = true;
      // Captured only once it is a drag, so clicks and double-clicks keep their target.
      scroller.current?.setPointerCapture(event.pointerId);
    }
    updateDrag();
  };

  const onPointerUp = (event: ReactPointerEvent) => {
    const state = dragState.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (state.active) {
      const target = dropMoveTarget(state.pages, state.insertion);
      if (target !== null) void movePages(tabId, state.pages, target);
    } else if (state.narrowOnClick) {
      setSelection(tabId, clickSelect(live.current.selection, live.current.ids, state.index));
    }
    endDrag();
  };

  // Esc cancels a drag before anything else hears it.
  useEffect(() => {
    if (!dragging) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [dragging, endDrag]);

  const onContextMenu = (event: ReactMouseEvent) => {
    const tile = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
    if (!tile) {
      event.preventDefault();
      return;
    }
    const index = Number(tile.dataset.index);
    const { ids, selection } = live.current;
    const id = ids[index]!;
    if (!selection.selected.has(id)) setSelection(tabId, clickSelect(selection, ids, index));
    const output = organizeBlock(doc, "output");
    const duplicate = organizeBlock(doc, "duplicate");
    const pagesBlocked = Boolean(blocked);
    const items: MenuEntry[] = [
      { id: "left", label: "Rotate left", shortcut: "Shift+R", disabled: pagesBlocked, onSelect: () => void rotatePages(tabId, -1) },
      { id: "right", label: "Rotate right", shortcut: "R", disabled: pagesBlocked, onSelect: () => void rotatePages(tabId, 1) },
      { id: "duplicate", label: "Duplicate", disabled: Boolean(duplicate), onSelect: () => void duplicatePages(tabId) },
      {
        id: "blank-before",
        label: "Insert blank page before",
        disabled: pagesBlocked,
        onSelect: () => void insertBlankPage(tabId, "before"),
      },
      {
        id: "blank-after",
        label: "Insert blank page after",
        disabled: pagesBlocked,
        onSelect: () => void insertBlankPage(tabId, "after"),
      },
      { id: "extract", label: "Extract…", disabled: Boolean(output), onSelect: () => void extractPages(tabId) },
      { type: "separator", id: "s" },
      { id: "delete", label: "Delete", shortcut: "Delete", danger: true, disabled: pagesBlocked, onSelect: () => void deletePages(tabId) },
    ];
    openContextMenu(event, "Page", items);
  };

  const onDoubleClick = (event: ReactMouseEvent) => {
    const tile = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
    if (tile) goToPage(tabId, Number(tile.dataset.index));
  };

  // Rows on screen, plus the focused page's row so focus is never lost.
  const rows: number[] = [];
  if (layout.count && range[1] >= range[0]) {
    // The range lags a page list or width change by one render: clamp it.
    const lastRow = Math.min(layout.rows - 1, Math.floor(range[1] / layout.columns));
    const firstRow = Math.min(lastRow, Math.floor(range[0] / layout.columns));
    const focusRow = focusIndex >= 0 ? Math.floor(focusIndex / layout.columns) : -1;
    if (focusRow >= 0 && focusRow < firstRow) rows.push(focusRow);
    for (let row = firstRow; row <= lastRow; row++) rows.push(row);
    if (focusRow > lastRow) rows.push(focusRow);
  }
  const focusMounted = focusIndex >= 0 && rows.includes(Math.floor(focusIndex / Math.max(1, layout.columns)));

  return (
    <div
      ref={scroller}
      className={styles.grid}
      role="grid"
      aria-label="Pages"
      aria-multiselectable="true"
      aria-rowcount={layout.rows}
      aria-colcount={layout.columns}
      data-region="organize"
      data-focus-region
      tabIndex={focusMounted ? -1 : 0}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        const { selection, ids } = live.current;
        const id = selection.focus ?? ids[0];
        if (!id) return;
        if (!selection.focus) setSelection(tabId, { ...selection, focus: id });
        pendingFocus.current = id;
        reveal(ids.indexOf(id));
      }}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={endDrag}
      onLostPointerCapture={(event) => {
        if (dragState.current?.pointerId === event.pointerId) endDrag();
      }}
      onContextMenu={onContextMenu}
      onDoubleClick={onDoubleClick}
    >
      <div className={styles.spacer} style={{ height: layout.total }}>
        {rows.map((row) => {
          const start = row * layout.columns;
          const end = Math.min(layout.count, start + layout.columns);
          const tiles = [];
          for (let index = start; index < end; index++) {
            const page = pages[index]!;
            tiles.push(
              <Tile
                key={page.id}
                id={page.id}
                index={index}
                label={page.label ?? String(index + 1)}
                cell={cellAt(layout, pages, index)}
                count={layout.count}
                column={index - start}
                selected={selection.selected.has(page.id)}
                tabStop={index === focusIndex}
                dragging={Boolean(drag?.ids.has(page.id))}
                broken={isPageBroken(doc, index, brokenFound)}
                blocked={blocked}
                renderer={renderer}
                onPill={onPill}
              />,
            );
          }
          return (
            <div
              key={row}
              role="row"
              aria-rowindex={row + 1}
              className={styles.row}
              style={{ top: layout.rowTops[row], height: rowHeight(layout, row) }}
            >
              {tiles}
            </div>
          );
        })}
        {drag?.bar && (
          <span
            className={styles.insertBar}
            style={{ left: drag.bar.x - 1, top: drag.bar.y, height: drag.bar.height }}
            aria-hidden="true"
          />
        )}
      </div>
      {drag && <DragGhost drag={drag} />}
    </div>
  );
}

/** The pressed page's picture, for the drag ghost. */
function dragPreview(element: HTMLElement, index: number, layout: GridLayout, pages: readonly PageInfo[]) {
  const source = element.querySelector<HTMLCanvasElement>(`[data-index="${index}"] canvas`);
  const box = cellAt(layout, pages, index).box;
  const scale = Math.min(1, 120 / Math.max(box.width, box.height));
  return { width: Math.round(box.width * scale), height: Math.round(box.height * scale), source };
}

function DragGhost({ drag }: { drag: DragView }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { width, height, source } = drag.preview;
  useLayoutEffect(() => {
    const target = canvas.current;
    if (!target) return;
    const ratio = window.devicePixelRatio || 1;
    target.width = Math.max(1, Math.round(width * ratio));
    target.height = Math.max(1, Math.round(height * ratio));
    const context = target.getContext("2d");
    if (!context) return;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, target.width, target.height);
    if (source && source.width > 0 && source.height > 0) {
      context.drawImage(source, 0, 0, target.width, target.height);
    }
  }, [source, width, height]);
  return createPortal(
    <div
      className={styles.ghost}
      style={{ transform: `translate(${drag.x + 12}px, ${drag.y + 12}px)` }}
      aria-hidden="true"
    >
      <canvas ref={canvas} style={{ width, height }} className={styles.ghostCanvas} />
      {drag.count > 1 && <span className={styles.ghostCount}>{drag.count}</span>}
    </div>,
    document.body,
  );
}

/**
 * FLIP: tiles start where their page was and slide to where it is now; new
 * pages fade in; turned pages turn. Positions come from the two layouts, so
 * tiles that were off screen slide in from the right place too.
 */
function animateChange(
  element: HTMLElement,
  before: { layout: GridLayout; pages: readonly PageInfo[]; indexOf: Map<string, number> },
  after: { layout: GridLayout; pages: readonly PageInfo[]; indexOf: Map<string, number> },
  tabId: string,
) {
  if (reducedMotion()) return;
  const turned = useOrganize.getState().turned[tabId] ?? {};
  const far = element.clientHeight * 1.5;
  for (const tile of element.querySelectorAll<HTMLElement>("[data-id]")) {
    const id = tile.dataset.id!;
    const now = after.indexOf.get(id);
    if (now === undefined) continue;
    const was = before.indexOf.get(id);
    const degrees = turned[id];
    if (degrees !== undefined && degrees % 360 !== 0) {
      const box = tile.querySelector<HTMLElement>("[data-box]");
      const signed = ((((degrees + 180) % 360) + 360) % 360) - 180;
      box?.animate([{ transform: `rotate(${-signed}deg)` }, { transform: "rotate(0deg)" }], MOTION);
    }
    if (was === undefined) {
      tile.animate([{ opacity: 0, transform: "scale(0.96)" }, { opacity: 1, transform: "none" }], MOTION);
      continue;
    }
    const from = cellAt(before.layout, before.pages, was);
    const to = cellAt(after.layout, after.pages, now);
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    if (dx === 0 && dy === 0) continue;
    if (Math.abs(dy) > far) {
      tile.animate([{ opacity: 0 }, { opacity: 1 }], MOTION);
      continue;
    }
    tile.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], MOTION);
  }
}
