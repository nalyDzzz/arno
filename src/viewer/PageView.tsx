// SPDX-License-Identifier: GPL-3.0-or-later
import { FileWarning } from "lucide-react";
import { memo, useLayoutEffect, useRef, type ReactNode } from "react";
import { Icon } from "../components/controls";
import type { Rotation } from "./layout";
import type { ViewRenderer } from "./renderers";
import { surfaceTransform } from "./tiles";
import styles from "./Viewer.module.css";

export interface PageOverlayProps {
  pageIndex: number;
  /** Size of the unrotated page surface in CSS pixels. */
  width: number;
  height: number;
  /** CSS pixels per PDF point. */
  scale: number;
}

/**
 * Extension point: text layer, links and find hits render here, inside the
 * rotated surface and outside the Dark pages filter.
 */
export type PageOverlay = (props: PageOverlayProps) => ReactNode;

interface PageViewProps {
  pageIndex: number;
  label: string;
  top: number;
  left: number;
  width: number;
  height: number;
  rotation: Rotation;
  /** CSS pixels per point at the current zoom. */
  cssScale: number;
  renderer: ViewRenderer;
  /** The engine cannot load this page: show a placeholder, request nothing. */
  broken?: boolean;
  overlay?: PageOverlay;
}

export const PageView = memo(function PageView({
  pageIndex,
  label,
  top,
  left,
  width,
  height,
  rotation,
  cssScale,
  renderer,
  broken,
  overlay,
}: PageViewProps) {
  const base = useRef<HTMLCanvasElement>(null);
  const tiles = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    renderer.attach(pageIndex, base.current!, tiles.current!);
    return () => renderer.detach(pageIndex);
  }, [renderer, pageIndex]);

  const quarter = rotation === 90 || rotation === 270;
  const surfaceWidth = quarter ? height : width;
  const surfaceHeight = quarter ? width : height;
  return (
    <div
      className={styles.page}
      style={{ top, left, width, height }}
      role="img"
      aria-roledescription="page"
      aria-label={broken ? `Page ${label}, can't be shown` : `Page ${label}`}
      data-page={pageIndex}
    >
      <div
        className={styles.surface}
        style={{
          width: surfaceWidth,
          height: surfaceHeight,
          transform: surfaceTransform(rotation, width, height),
        }}
      >
        <div className={styles.paper}>
          <canvas ref={base} className={styles.bitmap} />
          <div ref={tiles} className={styles.tiles} />
        </div>
        {overlay && !broken && (
          <div className={styles.overlay}>
            {overlay({ pageIndex, width: surfaceWidth, height: surfaceHeight, scale: cssScale })}
          </div>
        )}
      </div>
      {broken && (
        <div className={styles.broken}>
          <Icon icon={FileWarning} size={20} />
          <span className={styles.brokenTitle}>This page can't be shown</span>
          <span>It's damaged in the file. Other pages are not affected.</span>
        </div>
      )}
    </div>
  );
});
