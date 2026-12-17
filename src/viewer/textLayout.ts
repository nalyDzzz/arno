// SPDX-License-Identifier: GPL-3.0-or-later
// Placement of the transparent text-layer spans (ARCHITECTURE "Text layer").
// Everything here is in PDF points; the layer multiplies by its scale in CSS,
// so zooming changes one custom property instead of re-laying out spans.
import type { TextRun } from "../lib/api/types";

/** Vertical metrics of the layer's CSS font, as fractions of its font size. */
export interface FontMetrics {
  ascent: number;
  descent: number;
}

/**
 * Horizontal extent of `text.trimEnd()` drawn in the layer font at font
 * size 1: the ink from `inkLeft` to `inkRight`, relative to the pen origin.
 */
export interface InkExtent {
  inkLeft: number;
  inkRight: number;
}

/** A span's geometry in points. The layer turns lengths into CSS px. */
export interface SpanPlacement {
  /** Local top-left of the run box after rotation (the transform origin). */
  left: number;
  top: number;
  fontSize: number;
  /** Line height: the run box's height, so selection covers the box. */
  lineHeight: number;
  /** Clockwise rotation in degrees. */
  angle: number;
  /** Offset inside the rotated frame: ink to the box's left, baseline to the run's. */
  dx: number;
  dy: number;
  /** Horizontal stretch so the ink spans the run's width. */
  scaleX: number;
}

/** Narrower ink than this (points) is not stretched: spaces, hairlines. */
const MIN_INK = 0.01;

/**
 * Where a run's span goes. With `line-height: L` and font size F, a CSS line
 * box puts the baseline at L/2 + F·(ascent − descent)/2 from its top (half
 * leading above and below the content area). That is moved to the run's
 * baseline, and the ink of `text.trimEnd()` is stretched to `width` with its
 * left edge on the run's x. A trailing space stays in the span, after the
 * measured part, so selection and copy keep word breaks.
 */
export function placeRun(run: TextRun, ink: InkExtent, font: FontMetrics): SpanPlacement {
  const size = run.fontSize > 0 ? run.fontSize : run.height;
  const inkWidth = (ink.inkRight - ink.inkLeft) * size;
  const scaleX = inkWidth > MIN_INK && run.width > 0 ? run.width / inkWidth : 1;
  const baselineInBox = run.height / 2 + (size * (font.ascent - font.descent)) / 2;
  return {
    left: run.x,
    top: run.y,
    fontSize: size,
    lineHeight: run.height,
    angle: run.angle,
    dx: inkWidth > MIN_INK ? -scaleX * ink.inkLeft * size : 0,
    dy: run.baseline - baselineInBox,
    scaleX,
  };
}

/**
 * Index of the face whose natural ink width is closest to the run's width
 * (smallest stretch either way). Ties and unmeasurable runs pick face 0.
 */
export function chooseFace(run: Pick<TextRun, "width" | "fontSize" | "height">, inks: readonly InkExtent[]) {
  const size = run.fontSize > 0 ? run.fontSize : run.height;
  let best = 0;
  let bestError = Number.POSITIVE_INFINITY;
  inks.forEach((ink, index) => {
    const natural = (ink.inkRight - ink.inkLeft) * size;
    if (natural <= MIN_INK || run.width <= 0) return;
    const error = Math.abs(Math.log(run.width / natural));
    if (error < bestError - 1e-9) {
      best = index;
      bestError = error;
    }
  });
  return best;
}

/** A length in page points as CSS; `--s` on the layer is CSS pixels per point. */
export function pagePx(points: number) {
  return `calc(var(--s) * ${round(points)}px)`;
}

/** Position and size of an axis-aligned rectangle in page points. */
export function rectStyle(rect: { x: number; y: number; width: number; height: number }) {
  return { left: pagePx(rect.x), top: pagePx(rect.y), width: pagePx(rect.width), height: pagePx(rect.height) };
}

/** CSS for a placement. */
export function spanStyle(place: SpanPlacement) {
  const px = pagePx;
  const transforms: string[] = [];
  if (place.angle) transforms.push(`rotate(${round(place.angle)}deg)`);
  if (place.dx || place.dy) transforms.push(`translate(${px(place.dx)}, ${px(place.dy)})`);
  if (Math.abs(place.scaleX - 1) > 1e-4) transforms.push(`scaleX(${round(place.scaleX)})`);
  return {
    left: px(place.left),
    top: px(place.top),
    fontSize: px(place.fontSize),
    lineHeight: px(place.lineHeight),
    transform: transforms.length ? transforms.join(" ") : undefined,
  };
}

function round(value: number) {
  return Math.round(value * 1000) / 1000;
}
