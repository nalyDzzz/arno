// SPDX-License-Identifier: GPL-3.0-or-later
// Find hit positions as 2px ticks beside the vertical scrollbar (DESIGN.md
// 2.5), the current hit stronger. One canvas, since a search can list
// thousands of hits.
import { useLayoutEffect, useRef, type RefObject } from "react";
import { useFind } from "../find/findSession";
import { tickPositions } from "./destinations";
import type { Layout, PageSize } from "./layout";
import styles from "./Viewer.module.css";

export function FindTicks({
  tabId,
  layout,
  pages,
  scroller,
  viewportHeight,
}: {
  tabId: string;
  layout: Layout;
  pages: readonly PageSize[];
  scroller: RefObject<HTMLDivElement | null>;
  viewportHeight: number;
}) {
  const results = useFind((state) => state.tabs[tabId]?.results);
  const canvas = useRef<HTMLCanvasElement>(null);
  const count = results?.hits.length ?? 0;

  useLayoutEffect(() => {
    const element = canvas.current;
    const viewer = scroller.current;
    if (!element || !viewer || !results || count === 0) return;
    // Sit just left of the scrollbar, whatever its width.
    const gutter = viewer.offsetWidth - viewer.clientWidth;
    element.style.right = `${gutter}px`;
    element.style.height = `${viewportHeight}px`;
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(4 * dpr);
    const height = Math.round(viewportHeight * dpr);
    element.width = width;
    element.height = height;
    const context = element.getContext("2d");
    if (!context) return;
    const style = getComputedStyle(element);
    const positions = tickPositions(layout, pages, results.hits);
    context.clearRect(0, 0, width, height);
    context.fillStyle = style.color;
    const tick = Math.max(1, Math.round(2 * dpr));
    for (let i = 0; i < positions.length; i++) {
      if (i === results.current) continue;
      context.fillRect(
        0,
        Math.min(height - tick, Math.round(positions[i]! * height)),
        width,
        tick,
      );
    }
    if (results.current >= 0) {
      const strong = Math.round(3 * dpr);
      context.fillStyle = style.borderTopColor;
      context.fillRect(
        0,
        Math.min(
          height - strong,
          Math.round(positions[results.current]! * height),
        ),
        width,
        strong,
      );
    }
  }, [results, count, layout, pages, scroller, viewportHeight]);

  if (count === 0) return null;
  return <canvas ref={canvas} className={styles.ticks} aria-hidden="true" />;
}
