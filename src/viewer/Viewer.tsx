// SPDX-License-Identifier: GPL-3.0-or-later
// The continuous page view: virtualized pages, scroll and zoom anchoring,
// current page tracking, hand panning, and the render pipeline.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { DocumentInfo } from "../lib/api/types";
import { useRecents } from "../stores/recents";
import { useSettings } from "../stores/settings";
import { rotate, useViews, type ViewState } from "../stores/views";
import { cx } from "../components/controls";
import { handleDocumentError } from "../app/documentErrors";
import { isPageBroken, useBrokenPages } from "./brokenPages";
import { registerController, type ViewerController } from "./controllers";
import {
  CSS_PX_PER_POINT,
  anchoredScroll,
  computeLayout,
  currentPageAt,
  pointForAnchor,
  anchorAt,
  scrollTopForPage,
  visibleRange,
  type Anchor,
  type Layout,
} from "./layout";
import { PageLayers } from "./PageLayers";
import { PageView, type PageOverlay } from "./PageView";
import { ViewRenderer } from "./renderers";
import { installTextSelection } from "./textSelection";
import { useDevicePixelRatio } from "./useDevicePixelRatio";
import { MIN_ZOOM, clampZoom, maxZoomFor, rotatedSize, stepZoom, wheelZoom } from "./zoom";
import styles from "./Viewer.module.css";

export const PAGE_GAP = 16;
export const CANVAS_PADDING = 24;
/** Zoom gestures settle this long before sharp renders are requested. */
const SETTLE_MS = 160;
const LINE = 48;

interface ViewerProps {
  tabId: string;
  doc: DocumentInfo;
  view: ViewState;
}

export function Viewer({ tabId, doc, view }: ViewerProps) {
  const patch = useViews((state) => state.patch);
  const darkPages = useSettings((state) => state.darkPages);
  const scroller = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const dpr = useDevicePixelRatio();
  const pages = doc.pages;

  const renderer = useMemo(
    () =>
      new ViewRenderer(doc.docId, {
        isBroken: (index) => isPageBroken(doc, index),
        onFailure: (index, error) => {
          if (!handleDocumentError(doc.docId, error, index)) {
            console.warn(`Page ${index + 1} could not be rendered`, error);
          }
        },
      }),
    [doc],
  );
  const brokenFound = useBrokenPages((state) => state.byDoc[doc.docId]);
  const overlay = useCallback<PageOverlay>(
    (props) => <PageLayers tabId={tabId} docId={doc.docId} {...props} />,
    [tabId, doc.docId],
  );
  // A layout effect, so the renderer is live again before the relayout effect
  // below asks it for renders after a (StrictMode) remount.
  useLayoutEffect(() => {
    renderer.resume();
    return () => renderer.dispose();
  }, [renderer]);

  // Fit uses the widest and tallest pages, so every page fits and the zoom
  // does not jump while scrolling through mixed sizes.
  const extents = useMemo(() => {
    let width = 0;
    let height = 0;
    for (const page of pages) {
      const rotated = rotatedSize(page, view.rotation);
      width = Math.max(width, rotated.width);
      height = Math.max(height, rotated.height);
    }
    return { width: width || 612, height: height || 792 };
  }, [pages, view.rotation]);

  const maxZoom = useMemo(() => {
    let total = 0;
    for (const page of pages) total += rotatedSize(page, view.rotation).height * CSS_PX_PER_POINT;
    return maxZoomFor(total + pages.length * PAGE_GAP);
  }, [pages, view.rotation]);

  const ready = size.width > 0 && size.height > 0;
  let zoom = clampZoom(view.zoom, maxZoom);
  if (view.fit && ready) {
    const byWidth = (size.width - 2 * CANVAS_PADDING) / (extents.width * CSS_PX_PER_POINT);
    const byHeight = (size.height - 2 * CANVAS_PADDING) / (extents.height * CSS_PX_PER_POINT);
    zoom = clampZoom(view.fit === "width" ? byWidth : Math.min(byWidth, byHeight), maxZoom);
  }
  zoom = Math.max(MIN_ZOOM, zoom);

  const layout = useMemo(
    () =>
      computeLayout({
        pages,
        zoom,
        dpr,
        rotation: view.rotation,
        gap: PAGE_GAP,
        padding: CANVAS_PADDING,
        viewportWidth: size.width,
      }),
    [pages, zoom, dpr, view.rotation, size.width],
  );

  // Latest values for event handlers and the controller.
  const live = useRef({ layout, zoom, view, maxZoom });
  useLayoutEffect(() => {
    live.current = { layout, zoom, view, maxZoom };
  });

  const [range, setRange] = useState<[number, number]>([0, -1]);
  const pendingAnchor = useRef<{ x: number; y: number } | null>(null);
  const pendingPage = useRef<number | null>(null);
  const settled = useRef(true);
  const settleTimer = useRef<number | undefined>(undefined);
  const frame = useRef<number | undefined>(undefined);
  const previous = useRef<Layout | null>(null);
  /** Top-left of the viewport as of the last sync, saved when unmounting. */
  const lastAnchor = useRef<Anchor | null>(null);

  useEffect(() => {
    if (Math.abs(view.zoom - zoom) > 1e-9) patch(tabId, { zoom });
  }, [zoom, view.zoom, patch, tabId]);

  /** Reads the scroll position and updates range, current page and renders. */
  const sync = useCallback(() => {
    const element = scroller.current;
    if (!element || !ready) return;
    const { layout } = live.current;
    const top = element.scrollTop;
    const left = element.scrollLeft;
    const height = element.clientHeight;
    const width = element.clientWidth;
    const overscan = Math.min(Math.max(height, 400), 1600);
    const next = visibleRange(layout, top - overscan, top + height + overscan);
    setRange((current) => (current[0] === next[0] && current[1] === next[1] ? current : next));
    patch(tabId, { page: currentPageAt(layout, top, height) });
    lastAnchor.current = anchorAt(layout, left, top);
    renderer.update({
      layout,
      pages,
      range: next,
      viewport: { x: left, y: top, width, height },
      settled: settled.current,
    });
  }, [ready, patch, tabId, renderer, pages]);

  const scheduleSync = useCallback(() => {
    if (frame.current !== undefined) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      sync();
    });
  }, [sync]);

  useEffect(
    () => () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
      window.clearTimeout(settleTimer.current);
    },
    [],
  );

  // Viewport size.
  useLayoutEffect(() => {
    const element = scroller.current!;
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      setSize((current) => {
        if (current.width === next.width && current.height === next.height) return current;
        // On resize keep what is at the top center in place.
        if (current.width > 0) pendingAnchor.current ??= { x: next.width / 2, y: 0 };
        return next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Relayout: restore, anchor or jump, then sync.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !ready) return;
    const before = previous.current;
    const { view } = live.current;
    if (!before) {
      // First real layout: restore where this tab was.
      const position = view.anchor
        ? pointForAnchor(layout, view.anchor)
        : { x: 0, y: scrollTopForPage(layout, view.page) };
      element.scrollTop = position.y;
      element.scrollLeft = view.anchor ? position.x : Math.max(0, (layout.contentWidth - element.clientWidth) / 2);
    } else if (before !== layout) {
      if (before.scale !== layout.scale) {
        settled.current = false;
        window.clearTimeout(settleTimer.current);
        settleTimer.current = window.setTimeout(() => {
          settled.current = true;
          renderer.retry();
          sync();
        }, SETTLE_MS);
      }
      const point = pendingAnchor.current ?? {
        x: element.clientWidth / 2,
        y: element.clientHeight / 2,
      };
      const next = anchoredScroll(
        before,
        layout,
        { left: element.scrollLeft, top: element.scrollTop },
        { width: element.clientWidth, height: element.clientHeight, ...point },
      );
      element.scrollLeft = next.left;
      element.scrollTop = next.top;
    }
    if (pendingPage.current !== null) {
      element.scrollTop = scrollTopForPage(layout, pendingPage.current);
      pendingPage.current = null;
    }
    pendingAnchor.current = null;
    previous.current = layout;
    sync();
  }, [layout, ready, sync, renderer]);

  // Remember the position for remounts and the last page/zoom per file.
  const setView = useRecents((state) => state.setView);
  useEffect(
    () => () => {
      // Leaving the tab: keep the exact position, even within a page.
      const { view } = live.current;
      if (lastAnchor.current) useViews.getState().patch(tabId, { anchor: lastAnchor.current });
      useRecents.getState().setView(doc.path, {
        lastPage: view.page,
        zoom: view.zoom,
        fit: view.fit,
        rotation: view.rotation,
      });
    },
    [tabId, doc.path],
  );
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const element = scroller.current;
      if (element && previous.current) {
        patch(tabId, {
          anchor: anchorAt(previous.current, element.scrollLeft, element.scrollTop),
        });
      }
      setView(doc.path, {
        lastPage: view.page,
        zoom: view.zoom,
        fit: view.fit,
        rotation: view.rotation,
      });
    }, 400);
    return () => window.clearTimeout(timer);
  }, [view.page, view.zoom, view.fit, view.rotation, doc.path, patch, setView, tabId]);

  useEffect(() => installTextSelection(scroller.current!), []);

  // Ctrl+wheel and touchpad pinch zoom around the pointer.
  useEffect(() => {
    const element = scroller.current!;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      pendingAnchor.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const next = wheelZoom(live.current.zoom, event.deltaY, event.deltaMode, live.current.maxZoom);
      live.current.zoom = next;
      patch(tabId, { zoom: next, fit: null });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [patch, tabId]);

  // Hand tool and Space-drag panning.
  const [dragging, setDragging] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const space = useRef<{ held: boolean; shift: boolean; panned: boolean }>({
    held: false,
    shift: false,
    panned: false,
  });
  const drag = useRef<{ x: number; y: number; id: number } | null>(null);
  const onPointerDown = (event: ReactPointerEvent) => {
    const hand = live.current.view.tool === "hand" || space.current.held;
    if (!hand || event.button !== 0) return;
    event.preventDefault();
    scroller.current!.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
    space.current.panned = true;
    setDragging(true);
  };
  const onPointerMove = (event: ReactPointerEvent) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    scroller.current!.scrollBy(start.x - event.clientX, start.y - event.clientY);
    drag.current = { ...start, x: event.clientX, y: event.clientY };
  };
  const endDrag = (event: ReactPointerEvent) => {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  useEffect(() => {
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" || !space.current.held) return;
      const { shift, panned } = space.current;
      space.current = { held: false, shift: false, panned: false };
      setSpaceHeld(false);
      const element = scroller.current;
      if (!panned && element) {
        element.scrollBy({ top: (shift ? -1 : 1) * (element.clientHeight - LINE), behavior: "smooth" });
      }
    };
    const onBlur = () => {
      space.current = { held: false, shift: false, panned: false };
      setSpaceHeld(false);
    };
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Controller for toolbar buttons and shortcuts.
  useEffect(() => {
    const element = () => scroller.current!;
    const current = () => {
      const { layout } = live.current;
      return currentPageAt(layout, element().scrollTop, element().clientHeight);
    };
    const goToPage = (pageIndex: number) => {
      const { layout } = live.current;
      const target = Math.max(0, Math.min(layout.count - 1, pageIndex));
      element().scrollTop = scrollTopForPage(layout, target);
      patch(tabId, { page: target });
    };
    const zoomTo = (value: number) => {
      pendingAnchor.current = null;
      patch(tabId, { zoom: clampZoom(value, live.current.maxZoom), fit: null });
    };
    const controller: ViewerController = {
      goToPage,
      nextPage: () => goToPage(current() + 1),
      previousPage: () => goToPage(current() - 1),
      firstPage: () => goToPage(0),
      lastPage: () => {
        element().scrollTop = element().scrollHeight;
      },
      scrollScreen: (direction) =>
        element().scrollBy({ top: direction * (element().clientHeight - LINE), behavior: "smooth" }),
      scrollLine: (direction) => element().scrollBy({ top: direction * LINE, behavior: "smooth" }),
      scrollSideways: (direction) =>
        element().scrollBy({ left: direction * LINE, behavior: "smooth" }),
      pageFits: () => live.current.layout.contentWidth <= element().clientWidth + 0.5,
      zoomTo,
      zoomStep: (direction) => zoomTo(stepZoom(live.current.zoom, direction)),
      setFit: (fit) => {
        if (fit === "page") pendingPage.current = current();
        patch(tabId, { fit });
      },
      toggleFit: () => {
        const fit = live.current.view.fit === "page" ? "width" : "page";
        if (fit === "page") pendingPage.current = current();
        patch(tabId, { fit });
      },
      rotate: (direction) => {
        pendingAnchor.current = null;
        patch(tabId, { rotation: rotate(live.current.view.rotation, direction) });
      },
      armSpace: (shift) => {
        if (space.current.held) return;
        space.current = { held: true, shift, panned: false };
        setSpaceHeld(true);
      },
      focus: () => element().focus({ preventScroll: true }),
    };
    return registerController(tabId, controller);
  }, [patch, tabId]);

  const first = range[0];
  const last = Math.min(range[1], layout.count - 1);
  const mounted: number[] = [];
  for (let i = first; i <= last; i++) mounted.push(i);

  return (
    <div
      ref={scroller}
      className={cx(
        styles.scroller,
        darkPages && styles.darkPages,
        (view.tool === "hand" || spaceHeld) && styles.hand,
        dragging && styles.dragging,
      )}
      tabIndex={0}
      aria-label={doc.fileName}
      data-viewer
      data-tool={view.tool === "hand" || spaceHeld ? "hand" : "select"}
      data-rotation={view.rotation}
      onScroll={scheduleSync}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {ready && (
        <div
          className={styles.content}
          style={{ width: layout.contentWidth, height: layout.contentHeight }}
        >
          {mounted.map((index) => (
            <PageView
              key={index}
              pageIndex={index}
              label={pages[index]!.label ?? String(index + 1)}
              top={layout.tops[index]!}
              left={layout.lefts[index]!}
              width={layout.widths[index]!}
              height={layout.heights[index]!}
              rotation={view.rotation}
              cssScale={layout.scale / layout.dpr}
              renderer={renderer}
              broken={isPageBroken(doc, index, brokenFound)}
              overlay={overlay}
            />
          ))}
        </div>
      )}
    </div>
  );
}
