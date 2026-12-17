// SPDX-License-Identifier: GPL-3.0-or-later
// Watermarks, headers and footers, and page numbers: their defaults, the
// checks the engine makes (so the dialog can say what is wrong before
// sending), and where the engine puts the text on a page, so the dialog's
// preview matches the result (engine/edit/stamps.rs). Pure, so it can be
// tested.
import type { Color, StampPosition } from "../lib/api/types";

export type StampKind = "watermark" | "header" | "numbers";

export interface StampSpec {
  text: string;
  position: StampPosition;
  fontSize: number;
  color: Color;
  /** 0–1. */
  opacity: number;
  /** Clockwise degrees. */
  rotation: number;
  /** The number {n} starts at. */
  start: number;
}

export const STAMP_DEFAULTS: Record<StampKind, StampSpec> = {
  watermark: {
    text: "DRAFT",
    position: "center",
    fontSize: 72,
    color: [128, 128, 128],
    opacity: 0.3,
    rotation: -45,
    start: 1,
  },
  header: {
    text: "",
    position: "topCenter",
    fontSize: 10,
    color: [0, 0, 0],
    opacity: 1,
    rotation: 0,
    start: 1,
  },
  numbers: {
    text: "Page {n} of {total}",
    position: "bottomCenter",
    fontSize: 10,
    color: [0, 0, 0],
    opacity: 1,
    rotation: 0,
    start: 1,
  },
};

export const STAMP_TITLES: Record<StampKind, string> = {
  watermark: "Add watermark",
  header: "Add header or footer",
  numbers: "Add page numbers",
};

/** Page number formats offered for page numbers. */
export const NUMBER_FORMATS = ["{n}", "Page {n}", "Page {n} of {total}", "{n} / {total}", "- {n} -"];

/** Where the engine's margin puts stamps, in points from the page edge. */
export const STAMP_MARGIN = 18;

// Windows-1252 characters outside Latin-1 (the engine writes WinAnsi text).
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");

/** The first character the engine can't write in a stamp, if any. */
export function unsupportedCharacter(text: string): string | null {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (char === "\t" || (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(char)) continue;
    return char;
  }
  return null;
}

/** Why the engine would refuse these settings, in plain words; null when fine. */
export function stampError(spec: Pick<StampSpec, "text" | "fontSize" | "opacity" | "start">): string | null {
  if (!spec.text.trim()) return "Type the text to add.";
  if (/[\r\n]/.test(spec.text)) return "Stamps are one line of text.";
  if (new TextEncoder().encode(spec.text).length > 4096) return "The text is too long.";
  const char = unsupportedCharacter(spec.text);
  if (char) return `Stamps can use Western European letters only for now; "${char}" isn't one of them.`;
  if (!(spec.fontSize >= 1 && spec.fontSize <= 1000)) return "Choose a text size from 1 to 1000 points.";
  if (!(spec.opacity >= 0 && spec.opacity <= 1)) return "Choose an opacity from 0 to 100%.";
  if (!Number.isInteger(spec.start) || spec.start < 0) return "Page numbers start at 0 or more.";
  return null;
}

/** The text on the `ordinal`th page (0-based) of `total` stamped pages. */
export function stampText(text: string, ordinal: number, total: number, start = 1) {
  return text.replaceAll("{n}", String(start + ordinal)).replaceAll("{total}", String(total));
}

/**
 * Center of the stamp text on a page, in points from the page's top left as
 * shown (after its rotation), as the engine places it: 18pt from the edges,
 * the text's own width kept inside for left and right positions.
 */
export function stampCenter(
  page: { width: number; height: number },
  position: StampPosition,
  fontSize: number,
  textWidth: number,
) {
  const x =
    position === "topLeft" || position === "bottomLeft"
      ? STAMP_MARGIN + textWidth / 2
      : position === "topRight" || position === "bottomRight"
        ? page.width - STAMP_MARGIN - textWidth / 2
        : page.width / 2;
  const y =
    position === "topLeft" || position === "topCenter" || position === "topRight"
      ? STAMP_MARGIN + fontSize / 2
      : position === "center"
        ? page.height / 2
        : page.height - STAMP_MARGIN - fontSize / 2;
  return { x, y };
}

/** The engine draws the baseline this far below the center (in font sizes). */
export const BASELINE_OFFSET = 0.35;
