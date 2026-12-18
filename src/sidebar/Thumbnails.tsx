// SPDX-License-Identifier: GPL-3.0-or-later
// Virtualized thumbnail strip. Only items near the visible area mount; their
// canvases are painted by a ThumbRenderer at background priority.
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { FileWarning } from "lucide-react";
import { handleDocumentError } from "../app/documentErrors";
import { Icon, cx } from "../components/controls";
import { isPageBroken, useBrokenPages } from "../viewer/brokenPages";
import type { DocumentInfo } from "../lib/api/types";
import type { ViewState } from "../stores/views";
import { controllerFor } from "../viewer/controllers";
import { runCommand } from "../app/commands";
import { openContextMenu } from "../components/ContextMenu";
import { visibleRange, type Rotation } from "../viewer/layout";
import { ThumbRenderer } from "../viewer/renderers";
import { pageRevision, useEdits } from "../stores/edits";
import { surfaceTransform } from "../viewer/tiles";
import { useDevicePixelRatio } from "../viewer/useDevicePixelRatio";
import { THUMB_BOX_WIDTH, scrollToReveal, thumbBoxHeight, thumbLayout } from "./thumbLayout";
import styles from "./Sidebar.module.css";

const OVERSCAN = 480;

interface ThumbProps {
  index: number;
  label: string;
  top: number;
  boxHeight: number;
  rotation: Rotation;
  current: boolean;
  tabStop: boolean;
  count: number;
  broken: boolean;
  renderer: ThumbRenderer;
  onActivate: (index: number) => void;
}

const Thumb = memo(function Thumb({
  index,
  label,
  top,
  boxHeight,
  rotation,
  current,
  tabStop,
  count,
  broken,
  renderer,
  onActivate,
}: ThumbProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    renderer.attach(index, canvas.current!);
    return () => renderer.detach(index);
  }, [renderer, index]);

  const quarter = rotation === 90 || rotation === 270;
  return (
    <div
      role="option"
      id={`thumb-${index}`}
      data-index={index}
      aria-selected={current}
      aria-posinset={index + 1}
      aria-setsize={count}
      aria-label={broken ? `Page ${label}, can't be shown` : `Page ${label}`}
      tabIndex={tabStop ? 0 : -1}
      className={cx(styles.thumb, current && styles.current)}
      style={{ top }}
      onClick={() => onActivate(index)}
    >
      <div className={styles.box} style={{ width: THUMB_BOX_WIDTH, height: boxHeight }}>
        <canvas
          ref={canvas}
          className={styles.canvas}
          style={{
            width: quarter ? boxHeight : THUMB_BOX_WIDTH,
            height: quarter ? THUMB_BOX_WIDTH : boxHeight,
            transform: surfaceTransform(rotation, THUMB_BOX_WIDTH, boxHeight),
          }}
        />
        {broken && (
          <span className={styles.broken}>
            <Icon icon={FileWarning} size={20} />
          </span>
        )}
      </div>
      <span className={styles.label}>{label}</span>
    </div>
  );
});

export function Thumbnails({ tabId, doc, view }: { tabId: string; doc: DocumentInfo; view: ViewState }) {
  const scroller = useRef<HTMLDivElement>(null);
  const dpr = useDevicePixelRatio();
  const renderer = useMemo(
    () =>
      new ThumbRenderer(doc.docId, {
        isBroken: (index) => isPageBroken(doc, index),
        onFailure: (index, error) => void handleDocumentError(doc.docId, error, index),
        revisionOf: (index) => pageRevision(doc.docId, index),
      }),
    [doc],
  );
  // After an edit, give the page view a moment to render the changed page,
  // so the thumbnail can reuse its bitmap instead of asking again.
  const editVersion = useEdits((state) => state.docs[doc.docId]?.version ?? 0);
  const [settledVersion, setSettledVersion] = useState(editVersion);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettledVersion(editVersion), 400);
    return () => window.clearTimeout(timer);
  }, [editVersion]);
  const brokenFound = useBrokenPages((state) => state.byDoc[doc.docId]);
  useLayoutEffect(() => {
    renderer.resume();
    return () => renderer.dispose();
  }, [renderer]);

  const layout = useMemo(() => thumbLayout(doc.pages, view.rotation), [doc.pages, view.rotation]);
  const [range, setRange] = useState<[number, number]>([0, -1]);
  const [focusIndex, setFocusIndex] = useState(view.page);
  const pendingFocus = useRef<number | null>(null);
  const frame = useRef(0);

  const measure = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    const top = element.scrollTop;
    const next = visibleRange(layout, top - OVERSCAN, top + element.clientHeight + OVERSCAN);
    setRange((previous) => (previous[0] === next[0] && previous[1] === next[1] ? previous : next));
  }, [layout]);

  const onScroll = () => {
    cancelAnimationFrame(frame.current);
    frame.current = requestAnimationFrame(measure);
  };

  useLayoutEffect(() => {
    measure();
    const element = scroller.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, [measure]);

  // Render what is mounted, nearest to the middle of the visible area first.
  useEffect(() => {
    const element = scroller.current;
    const middle = element
      ? visibleRange(layout, element.scrollTop + element.clientHeight / 2, element.scrollTop + element.clientHeight / 2 + 1)[0]
      : 0;
    renderer.update({
      pages: doc.pages,
      rotation: view.rotation,
      range,
      boxWidth: THUMB_BOX_WIDTH,
      dpr,
      focus: middle,
    });
  }, [renderer, range, layout, doc.pages, view.rotation, dpr, settledVersion]);

  const reveal = useCallback(
    (index: number) => {
      const element = scroller.current;
      if (!element) return;
      const target = scrollToReveal(layout, index, element.scrollTop, element.clientHeight);
      if (target !== null) {
        element.scrollTop = target;
        measure();
      }
    },
    [layout, measure],
  );

  // Follow the current page unless focus is in the list (the user is browsing).
  useEffect(() => {
    if (scroller.current?.contains(document.activeElement)) return;
    setFocusIndex(view.page);
    reveal(view.page);
  }, [view.page, reveal]);

  useLayoutEffect(() => {
    if (pendingFocus.current === null) return;
    const item = scroller.current?.querySelector<HTMLElement>(`[data-index="${pendingFocus.current}"]`);
    if (item) {
      item.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
  });

  const moveFocus = (index: number) => {
    const next = Math.max(0, Math.min(doc.pageCount - 1, index));
    setFocusIndex(next);
    pendingFocus.current = next;
    reveal(next);
  };

  const goTo = useCallback(
    (index: number) => {
      setFocusIndex(index);
      controllerFor(tabId)?.jumpToPage(index);
    },
    [tabId],
  );

  const onKeyDown = (event: KeyboardEvent) => {
    const perScreen = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 400) / 200));
    const moves: Record<string, number> = {
      ArrowDown: focusIndex + 1,
      ArrowUp: focusIndex - 1,
      PageDown: focusIndex + perScreen,
      PageUp: focusIndex - perScreen,
      Home: 0,
      End: doc.pageCount - 1,
    };
    if (event.key in moves && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      moveFocus(moves[event.key]!);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      goTo(focusIndex);
    }
  };

  const items = [];
  const last = Math.min(range[1], doc.pageCount - 1);
  for (let index = range[0]; index <= last; index++) {
    const page = doc.pages[index]!;
    items.push(
      <Thumb
        key={index}
        index={index}
        label={page.label ?? String(index + 1)}
        top={layout.tops[index]!}
        boxHeight={thumbBoxHeight(page, view.rotation)}
        rotation={view.rotation}
        current={index === view.page}
        tabStop={index === focusIndex}
        count={doc.pageCount}
        broken={isPageBroken(doc, index, brokenFound)}
        renderer={renderer}
        onActivate={goTo}
      />,
    );
  }

  return (
    <div
      ref={scroller}
      className={styles.list}
      role="listbox"
      aria-label="Pages"
      data-focus-region
      // Keeps the list reachable with Tab when the focusable item scrolled away.
      tabIndex={focusIndex >= range[0] && focusIndex <= last ? -1 : 0}
      onFocus={(event) => {
        if (event.target === event.currentTarget) moveFocus(focusIndex);
      }}
      onScroll={onScroll}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => {
        const item = (event.target as HTMLElement).closest<HTMLElement>("[data-index]");
        const index = item ? Number(item.dataset.index) : focusIndex;
        if (item) setFocusIndex(index);
        openContextMenu(event, "Page", [
          { id: "go", label: "Go to page", onSelect: () => goTo(index) },
          { type: "separator", id: "s1" },
          { type: "header", id: "rotate", label: "Rotate view" },
          {
            id: "rotate-cw",
            label: "Clockwise",
            shortcut: "Ctrl+Shift+Plus",
            onSelect: () => runCommand("rotateClockwise"),
          },
          {
            id: "rotate-ccw",
            label: "Counterclockwise",
            shortcut: "Ctrl+Shift+Minus",
            onSelect: () => runCommand("rotateCounterclockwise"),
          },
        ]);
      }}
    >
      <div className={styles.spacer} style={{ height: layout.total }}>
        {items}
      </div>
    </div>
  );
}
