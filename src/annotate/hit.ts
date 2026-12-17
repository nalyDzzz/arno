// SPDX-License-Identifier: GPL-3.0-or-later
// Screen to page for the annotation layer and the canvas context menu, and
// which annotation lies under a point.
import type { Annotation, Point } from "../lib/api/types";
import type { Rotation } from "../viewer/layout";
import { boxToPage } from "../viewer/textHit";
import { containsPoint } from "./geometry";

/** A client point in page points, from the page's (rotated) box. */
export function clientToPage(
  pageElement: HTMLElement,
  clientX: number,
  clientY: number,
  rotation: Rotation,
  scale: number,
): Point {
  const box = pageElement.getBoundingClientRect();
  const quarter = rotation === 90 || rotation === 270;
  return boxToPage(
    clientX - box.left,
    clientY - box.top,
    rotation,
    quarter ? box.height : box.width,
    quarter ? box.width : box.height,
    scale,
  );
}

/** The topmost annotation under a point (the last one drawn), with some slop. */
export function hitAnnotation<T extends Pick<Annotation, "rect">>(
  annotations: readonly T[],
  point: Point,
  slop = 2,
): T | undefined {
  let best: T | undefined;
  let bestArea = Infinity;
  for (const annotation of annotations) {
    if (!containsPoint(annotation.rect, point, slop)) continue;
    // Small annotations sit on top of big ones visually; prefer them.
    const area = annotation.rect.width * annotation.rect.height;
    if (area <= bestArea) {
      best = annotation;
      bestArea = area;
    }
  }
  return best;
}

let cancelGesture: (() => void) | null = null;

/** The layer with a gesture in progress registers how to cancel it (Esc). */
export function setGestureCancel(cancel: (() => void) | null) {
  cancelGesture = cancel;
}

/** Cancels a drag in progress; false when there is none. */
export function cancelActiveGesture(): boolean {
  if (!cancelGesture) return false;
  const cancel = cancelGesture;
  cancelGesture = null;
  cancel();
  return true;
}
