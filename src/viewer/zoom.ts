// SPDX-License-Identifier: GPL-3.0-or-later
import { CSS_PX_PER_POINT, type PageSize, type Rotation, isQuarterTurn } from "./layout";

export type FitMode = "width" | "page";

/** Zoom steps from DESIGN.md 2.6, as factors (1 = 100%). */
export const ZOOM_PRESETS = [
  0.1, 0.25, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 3, 4, 8, 16,
] as const;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 16;

export function clampZoom(zoom: number, max = MAX_ZOOM) {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(Math.max(zoom, MIN_ZOOM), Math.max(MIN_ZOOM, max));
}

/** Next preset above (direction 1) or below (-1) the current zoom. */
export function stepZoom(zoom: number, direction: 1 | -1) {
  const epsilon = 0.001;
  if (direction > 0) {
    return ZOOM_PRESETS.find((preset) => preset > zoom + epsilon) ?? MAX_ZOOM;
  }
  for (let i = ZOOM_PRESETS.length - 1; i >= 0; i--) {
    if (ZOOM_PRESETS[i]! < zoom - epsilon) return ZOOM_PRESETS[i]!;
  }
  return MIN_ZOOM;
}

/**
 * Ctrl+wheel and touchpad pinch (which WebView2 delivers as Ctrl+wheel) zoom
 * continuously: one mouse notch (100px) is about 28%, pinch deltas are small.
 */
export function wheelZoom(zoom: number, deltaY: number, deltaMode = 0, max = MAX_ZOOM) {
  const pixels = deltaMode === 1 ? deltaY * 40 : deltaMode === 2 ? deltaY * 800 : deltaY;
  const limited = Math.max(-300, Math.min(300, pixels));
  return clampZoom(zoom * Math.exp(-limited * 0.0025), max);
}

export function rotatedSize(page: PageSize, rotation: Rotation): PageSize {
  return isQuarterTurn(rotation) ? { width: page.height, height: page.width } : page;
}

/** Zoom that fits a page (in points, already rotated) into the viewport. */
export function fitZoom(
  mode: FitMode,
  page: PageSize,
  viewportWidth: number,
  viewportHeight: number,
  padding: number,
) {
  const width = (viewportWidth - 2 * padding) / (page.width * CSS_PX_PER_POINT);
  if (mode === "width") return clampZoom(width);
  const height = (viewportHeight - 2 * padding) / (page.height * CSS_PX_PER_POINT);
  return clampZoom(Math.min(width, height));
}

/** Parses what people type in the zoom box: "135", "135%", "1,5" is not a zoom. */
export function parseZoomInput(text: string): number | null {
  const match = /^\s*(\d+(?:[.,]\d+)?)\s*%?\s*$/.exec(text);
  if (!match) return null;
  const percent = Number(match[1]!.replace(",", "."));
  if (!Number.isFinite(percent) || percent <= 0) return null;
  return clampZoom(percent / 100);
}

export function formatZoom(zoom: number) {
  return `${Math.round(zoom * 100)}%`;
}

/**
 * Largest zoom whose layout stays inside the browser's maximum element size
 * (about 33.5 million CSS pixels), so huge documents cannot overflow it.
 */
export function maxZoomFor(contentHeightAtZoomOne: number, limit = 30_000_000) {
  if (contentHeightAtZoomOne <= 0) return MAX_ZOOM;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, limit / contentHeightAtZoomOne));
}
