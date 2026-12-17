// SPDX-License-Identifier: GPL-3.0-or-later
// New annotations from finished gestures and the current tool style, in the
// shape the engine expects (ARCHITECTURE, phase 2 contract).
import type { AnnotationPatch, NewAnnotation, Point, Quad, Rect } from "../lib/api/types";
import { finishInk, inflate, inkRect, keepOnPage, lineRect, quadsBounds, rectFromPoints } from "./geometry";
import type { PageSize } from "./gesture";
import { TOOLS, type MarkupTool, type ShapeTool, type ToolStyle } from "./tools";

/** Size of a sticky note's icon on the page, in points. */
export const NOTE_SIZE = 20;
/** A click with the rectangle or ellipse tool makes a shape this big. */
export const DEFAULT_SHAPE = { width: 96, height: 64 };
/** Shapes and lines smaller than this (points) are treated as a click. */
export const MIN_SHAPE = 2;

function style(tool: keyof typeof TOOLS, s: ToolStyle): AnnotationPatch {
  const options = TOOLS[tool].options;
  const patch: AnnotationPatch = { color: s.color };
  if (options.includes("opacity")) patch.opacity = s.opacity;
  if (options.includes("strokeWidth")) patch.strokeWidth = s.strokeWidth;
  if (options.includes("fontSize")) patch.fontSize = s.fontSize;
  return patch;
}

export function markupAnnotation(tool: MarkupTool, quads: Quad[], s: ToolStyle): NewAnnotation | null {
  const rect = quadsBounds(quads);
  if (!rect || quads.length === 0) return null;
  return { subtype: TOOLS[tool].subtype!, rect, quads, ...style(tool, s) };
}

export function inkAnnotation(samples: readonly Point[], s: ToolStyle): NewAnnotation | null {
  const path = finishInk(samples);
  const rect = inkRect([path], s.strokeWidth);
  if (!rect || path.length < 2) return null;
  return { subtype: "Ink", rect, inkPaths: [path], ...style("pen", s) };
}

export function shapeAnnotation(
  tool: ShapeTool,
  from: Point,
  to: Point,
  s: ToolStyle,
): NewAnnotation | null {
  if (tool === "line" || tool === "arrow") {
    if (Math.hypot(to.x - from.x, to.y - from.y) < MIN_SHAPE) return null;
    const line: [Point, Point] = [from, to];
    const arrow = tool === "arrow";
    return {
      subtype: "Line",
      rect: lineRect(line, s.strokeWidth, arrow),
      line,
      lineEndings: ["None", arrow ? "OpenArrow" : "None"],
      ...style(tool, s),
    };
  }
  const rect = rectFromPoints(from, to);
  if (rect.width < MIN_SHAPE || rect.height < MIN_SHAPE) return null;
  return { subtype: tool === "rectangle" ? "Square" : "Circle", rect, ...style(tool, s) };
}

/** A click with a shape tool: a default-size shape (or line) starting there. */
export function defaultShape(tool: ShapeTool, at: Point, s: ToolStyle, page: PageSize): NewAnnotation | null {
  const box = keepOnPage({ x: at.x, y: at.y, ...DEFAULT_SHAPE }, page);
  if (tool === "line" || tool === "arrow") {
    return shapeAnnotation(tool, { x: box.x, y: box.y + box.height / 2 }, {
      x: box.x + box.width,
      y: box.y + box.height / 2,
    }, s);
  }
  return shapeAnnotation(tool, { x: box.x, y: box.y }, { x: box.x + box.width, y: box.y + box.height }, s);
}

export function noteAnnotation(at: Point, contents: string, s: ToolStyle, page: PageSize): NewAnnotation {
  const rect = keepOnPage({ x: at.x - NOTE_SIZE / 2, y: at.y - NOTE_SIZE / 2, width: NOTE_SIZE, height: NOTE_SIZE }, page);
  return { subtype: "Text", rect, contents, icon: "Comment", ...style("note", s) };
}

/** Measures a line of text at font size 1, in points (Helvetica metrics). */
export type MeasureText = (line: string) => number;

/**
 * Give new text boxes room for each explicit line at its natural width.
 * Resized boxes wrap inside the resulting rectangle in the engine.
 */
export function textBoxRect(at: Point, contents: string, fontSize: number, measure: MeasureText): Rect {
  const lines = contents.split(/\r?\n/);
  const widest = Math.max(0, ...lines.map((line) => measure(line) * fontSize));
  const width = Math.max(widest + 6, fontSize * 2);
  const height = fontSize + (lines.length - 1) * fontSize * 1.2 + fontSize * 0.35;
  return { x: at.x, y: at.y, width, height };
}

export function textBoxAnnotation(
  at: Point,
  contents: string,
  s: ToolStyle,
  measure: MeasureText,
  page: PageSize,
): NewAnnotation {
  const rect = keepOnPage(textBoxRect(at, contents, s.fontSize, measure), page);
  return { subtype: "FreeText", rect, contents, ...style("textbox", s) };
}

/** Width of a newly placed signature, in points. */
export const SIGNATURE_WIDTH = 160;

/** A signature stamp centered on the click, sized by the image's proportions. */
export function signatureRect(at: Point, aspect: number, page: PageSize, width = SIGNATURE_WIDTH): Rect {
  const w = Math.min(width, page.width * 0.8);
  const h = w / (aspect > 0 ? aspect : 3);
  return keepOnPage({ x: at.x - w / 2, y: at.y - h / 2, width: w, height: h }, page);
}

export function signatureAnnotation(rect: Rect, png: Uint8Array, label: "Signature" | "Initials" = "Signature"): NewAnnotation {
  return { subtype: "Stamp", role: label === "Initials" ? "initials" : "signature", rect, imagePng: Array.from(png), contents: label };
}

/** Where on the page to show the selection frame for an annotation. */
export function selectionFrame(rect: Rect) {
  return inflate(rect, 1);
}
