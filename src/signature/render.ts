// SPDX-License-Identifier: GPL-3.0-or-later
// Turning a drawn, typed or imported signature into a transparent PNG,
// trimmed to the ink, with canvases in the web view (nothing leaves it).
import type { Point } from "../lib/api/types";
import { fitScale, inkBounds, inkCoverage, padBounds, paperLevels, removeBackground } from "./pixels";

export interface SignatureImage {
  dataUrl: string;
  width: number;
  height: number;
  /** Share of the source that kept ink (photos: high when the paper stayed). */
  coverage?: number;
}

/** A stroke as drawn: points in canvas pixels. */
export type Stroke = Point[];

/**
 * Draws strokes as smooth curves: quadratic segments through the midpoints
 * of the (already steadied) samples, with round caps so a tap is a dot.
 */
export function drawStrokes(context: CanvasRenderingContext2D, strokes: readonly Stroke[], color: string, width: number) {
  context.strokeStyle = color;
  context.fillStyle = color;
  context.lineWidth = width;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const stroke of strokes) {
    if (stroke.length === 0) continue;
    if (stroke.length === 1) {
      context.beginPath();
      context.arc(stroke[0]!.x, stroke[0]!.y, width / 2, 0, Math.PI * 2);
      context.fill();
      continue;
    }
    context.beginPath();
    context.moveTo(stroke[0]!.x, stroke[0]!.y);
    for (let i = 1; i < stroke.length - 1; i++) {
      const p = stroke[i]!;
      const q = stroke[i + 1]!;
      context.quadraticCurveTo(p.x, p.y, (p.x + q.x) / 2, (p.y + q.y) / 2);
    }
    const last = stroke[stroke.length - 1]!;
    context.lineTo(last.x, last.y);
    context.stroke();
  }
}

function canvas(width: number, height: number) {
  const element = document.createElement("canvas");
  element.width = Math.max(1, Math.round(width));
  element.height = Math.max(1, Math.round(height));
  return element;
}

/** Trims a canvas to its ink plus a margin and encodes it; null when it holds nothing. */
export function exportTrimmed(source: HTMLCanvasElement, margin = 6): SignatureImage | null {
  const context = source.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const data = context.getImageData(0, 0, source.width, source.height).data;
  const bounds = inkBounds(data, source.width, source.height);
  if (!bounds) return null;
  const box = padBounds(bounds, margin, source.width, source.height);
  const out = canvas(box.width, box.height);
  out.getContext("2d")!.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
  return { dataUrl: out.toDataURL("image/png"), width: box.width, height: box.height };
}

/** The drawing pad's strokes, redrawn at its pixel size, as a PNG. */
export function strokesImage(strokes: readonly Stroke[], width: number, height: number, color: string, lineWidth: number) {
  const out = canvas(width, height);
  drawStrokes(out.getContext("2d")!, strokes, color, lineWidth);
  return exportTrimmed(out);
}

/** The CSS font shorthand for a script font at a size. */
export function fontShorthand(font: ScriptFont, size: number) {
  return `${font.italic ? "italic " : ""}${size}px ${font.family}`;
}

/** A typed name in a handwriting font, as a PNG. */
export function textImage(text: string, font: ScriptFont, color: string, size = 120): SignatureImage | null {
  const value = text.trim();
  if (!value) return null;
  const probe = canvas(1, 1).getContext("2d")!;
  probe.font = fontShorthand(font, size);
  const width = probe.measureText(value).width;
  const out = canvas(width + size, size * 1.8);
  const context = out.getContext("2d")!;
  context.font = fontShorthand(font, size);
  context.fillStyle = color;
  context.textBaseline = "alphabetic";
  context.fillText(value, size / 2, size * 1.2);
  return exportTrimmed(out);
}

/**
 * A photo or scan of a signature: scaled within the limits, its paper made
 * transparent (strength 0 keeps the image as it is), trimmed.
 */
export function photoImage(bitmap: ImageBitmap, strength: number): SignatureImage | null {
  const scale = fitScale(bitmap.width, bitmap.height);
  const out = canvas(bitmap.width * scale, bitmap.height * scale);
  const context = out.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0, out.width, out.height);
  let coverage: number | undefined;
  if (strength > 0) {
    const pixels = context.getImageData(0, 0, out.width, out.height);
    const cell = Math.max(16, Math.round(Math.max(out.width, out.height) / 40));
    const levels = paperLevels(pixels.data, out.width, out.height, cell);
    removeBackground(pixels.data, backgroundThreshold(strength), 48, levels);
    coverage = inkCoverage(pixels.data);
    context.putImageData(pixels, 0, 0);
  }
  const image = exportTrimmed(out, 2);
  return image && { ...image, coverage };
}

/** Strength 1–100 to the brightness above which pixels count as paper. */
export function backgroundThreshold(strength: number) {
  return Math.round(255 - Math.max(0, Math.min(100, strength)) * 1.2);
}

/**
 * Whether a font is installed: text in it measures differently from the
 * same text in each generic fallback.
 */
export function fontInstalled(family: string): boolean {
  const context = canvas(1, 1).getContext("2d");
  if (!context) return false;
  const sample = "Signature abcdefghij 0123";
  return ["monospace", "serif", "sans-serif"].every((fallback) => {
    context.font = `40px ${fallback}`;
    const base = context.measureText(sample).width;
    context.font = `40px "${family}", ${fallback}`;
    return Math.abs(context.measureText(sample).width - base) > 0.5;
  });
}

/** Handwriting fonts Windows and Office install, best first. */
const SCRIPT_FONTS = ["Segoe Script", "Ink Free", "Lucida Handwriting", "Brush Script MT", "Freestyle Script", "Mistral", "Gabriola"];

export interface ScriptFont {
  label: string;
  /** CSS font-family list. */
  family: string;
  italic?: boolean;
}

/** Up to four installed handwriting fonts, or a generic cursive face when none is. */
export function scriptFonts(installed: (family: string) => boolean = fontInstalled): ScriptFont[] {
  const found = SCRIPT_FONTS.filter(installed)
    .slice(0, 4)
    .map((family) => ({ label: family, family: `"${family}", cursive` }));
  if (found.length > 0) return found;
  return [
    { label: "Handwriting", family: "cursive" },
    { label: "Italic serif", family: "Georgia, serif", italic: true },
  ];
}
