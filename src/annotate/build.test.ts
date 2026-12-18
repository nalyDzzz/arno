// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import tokensCss from "../styles/tokens.css?raw";
import type { Quad, TextRun } from "../lib/api/types";
import {
  defaultShape,
  inkAnnotation,
  markupAnnotation,
  noteAnnotation,
  shapeAnnotation,
  signatureAnnotation,
  signatureRect,
  textBoxRect,
} from "./build";
import { formatPdfDate, parsePdfDate } from "./dates";
import { hitAnnotation } from "./hit";
import { nearestRun } from "../viewer/textHit";
import { firstChar, lastChar, pageRange } from "./textRange";
import {
  DEFAULT_STYLES,
  HIGHLIGHT_COLORS,
  INK_COLORS,
  annotationKind,
  colorToHex,
  hexToColor,
  sanitizeStyles,
  toolForAnnotation,
} from "./tools";

const page = { width: 612, height: 792 };

describe("new annotations", () => {
  test("highlights carry quads, a bounding rect and the tool's color", () => {
    const quad: Quad = [
      { x: 10, y: 10 },
      { x: 50, y: 10 },
      { x: 10, y: 22 },
      { x: 50, y: 22 },
    ];
    const highlight = markupAnnotation("highlight", [quad], DEFAULT_STYLES.highlight);
    expect(highlight).toMatchObject({
      subtype: "Highlight",
      rect: { x: 10, y: 10, width: 40, height: 12 },
      quads: [quad],
      color: hexToColor("#ffe14d"),
      opacity: 1,
    });
    expect(highlight).not.toHaveProperty("strokeWidth");
    expect(markupAnnotation("strikeout", [quad], DEFAULT_STYLES.strikeout)).toMatchObject({
      subtype: "StrikeOut",
      strokeWidth: 1,
    });
    expect(markupAnnotation("highlight", [], DEFAULT_STYLES.highlight)).toBeNull();
  });

  test("ink is smoothed and gets a rect with room for the stroke", () => {
    const ink = inkAnnotation(
      [
        { x: 0, y: 0 },
        { x: 5, y: 5 },
        { x: 10, y: 0 },
      ],
      DEFAULT_STYLES.pen,
    );
    expect(ink?.subtype).toBe("Ink");
    expect(ink!.inkPaths![0]!.length).toBeGreaterThanOrEqual(2);
    expect(ink!.rect.x).toBeLessThan(0);
  });

  test("arrows are lines with an open arrowhead at the end", () => {
    const arrow = shapeAnnotation("arrow", { x: 0, y: 0 }, { x: 100, y: 0 }, DEFAULT_STYLES.arrow);
    expect(arrow).toMatchObject({ subtype: "Line", lineEndings: ["None", "OpenArrow"], line: [{ x: 0, y: 0 }, { x: 100, y: 0 }] });
    expect(shapeAnnotation("line", { x: 0, y: 0 }, { x: 1, y: 0 }, DEFAULT_STYLES.line)).toBeNull();
    expect(shapeAnnotation("ellipse", { x: 0, y: 0 }, { x: 40, y: 30 }, DEFAULT_STYLES.ellipse)).toMatchObject({
      subtype: "Circle",
      rect: { x: 0, y: 0, width: 40, height: 30 },
    });
  });

  test("a click makes a default shape that fits on the page", () => {
    const shape = defaultShape("rectangle", { x: 600, y: 780 }, DEFAULT_STYLES.rectangle, page);
    expect(shape!.rect.x + shape!.rect.width).toBeLessThanOrEqual(612);
    expect(shape!.rect.y + shape!.rect.height).toBeLessThanOrEqual(792);
  });

  test("notes are centered on the click with the Comment icon", () => {
    expect(noteAnnotation({ x: 100, y: 100 }, "Check this", DEFAULT_STYLES.note, page)).toMatchObject({
      subtype: "Text",
      rect: { x: 90, y: 90, width: 20, height: 20 },
      contents: "Check this",
      icon: "Comment",
    });
  });

  test("text boxes fit their lines (no wrapping in the engine)", () => {
    const measure = (line: string) => line.length * 0.5;
    const box = textBoxRect({ x: 10, y: 10 }, "abcd\nab", 10, measure);
    expect(box.width).toBeCloseTo(4 * 0.5 * 10 + 6);
    expect(box.height).toBeCloseTo(10 + 12 + 3.5);
  });

  test("signatures keep the image's proportions and send PNG bytes", () => {
    const rect = signatureRect({ x: 300, y: 400 }, 4, page);
    expect(rect.width / rect.height).toBeCloseTo(4);
    expect(rect.x + rect.width / 2).toBeCloseTo(300);
    const stamp = signatureAnnotation(rect, new Uint8Array([137, 80, 78, 71]));
    expect(stamp).toMatchObject({ subtype: "Stamp", role: "signature", imagePng: [137, 80, 78, 71] });
  });
});

describe("palette and tools", () => {
  test("the palette matches the annotation tokens in tokens.css", () => {
    const tokens = [...tokensCss.matchAll(/--annot-[a-z-]+:\s*(#[0-9a-f]{6})/gi)].map((m) => m[1]!.toLowerCase());
    expect(tokens).toEqual([...HIGHLIGHT_COLORS, ...INK_COLORS].map((swatch) => swatch.hex));
  });

  test("colors round-trip between hex and RGB", () => {
    expect(hexToColor("#d13438")).toEqual([209, 52, 56]);
    expect(colorToHex([209, 52, 56])).toBe("#d13438");
  });

  test("saved styles are checked and fall back to defaults", () => {
    const styles = sanitizeStyles({ highlight: { color: [1, 2, 3], opacity: 7 }, pen: { color: "red", strokeWidth: -1 } });
    expect(styles.highlight.color).toEqual([1, 2, 3]);
    expect(styles.highlight.opacity).toBe(1);
    expect(styles.pen.color).toEqual(DEFAULT_STYLES.pen.color);
    expect(styles.pen.strokeWidth).toBe(0.5);
    expect(sanitizeStyles(null)).toEqual(DEFAULT_STYLES);
  });

  test("annotations map back to the tool that edits them", () => {
    expect(toolForAnnotation({ subtype: "Line", lineEndings: ["None", "OpenArrow"] })).toBe("arrow");
    expect(toolForAnnotation({ subtype: "Line", lineEndings: ["None", "None"] })).toBe("line");
    expect(toolForAnnotation({ subtype: "Stamp" })).toBeNull();
    expect(annotationKind({ subtype: "FreeText" })).toBe("Text box");
    expect(annotationKind({ subtype: "FileAttachment" })).toBe("File Attachment");
  });
});

describe("text ranges", () => {
  const run = (text: string, x: number, y = 0): TextRun => ({
    text,
    x,
    y,
    width: text.length * 10,
    height: 12,
    baseline: 10,
    fontSize: 12,
    angle: 0,
    eol: false,
  });

  test("proportional text keeps exact DOM boundaries across a space", () => {
    const runs = [run("Wi   next", 0)];
    expect(pageRange(0, runs, { run: 0, char: 0 }, { run: 0, char: 5 })?.to).toEqual({ run: 0, offset: 2 });
    expect(pageRange(0, runs, { run: 0, char: 2 }, { run: 0, char: 7 })?.from).toEqual({ run: 0, offset: 5 });
  });

  test("either side of a column gap stops before the next column", () => {
    const runs = [
      { ...run("Wi ", 0), width: 20, glyphCenters: [8, 18] },
      { ...run("ab", 100), glyphCenters: [5, 15] },
    ];
    const caret = (x: number) => {
      const hit = nearestRun(runs, x, 5)!;
      return { run: hit.run, char: hit.offset };
    };
    for (const x of [25, 95]) {
      expect(pageRange(0, runs, caret(0), caret(x))?.to).toEqual({ run: 0, offset: 2 });
      expect(pageRange(0, runs, caret(x), caret(120))?.from).toEqual({ run: 1, offset: 0 });
    }
    expect(pageRange(0, runs, caret(25), caret(95))).toBeNull();
  });

  test("blank ends are skipped", () => {
    const runs = [run("ab ", 0), run("  cd", 40)];
    expect(firstChar(runs, { run: 0, char: 2 })).toEqual({ run: 1, char: 2 });
    expect(lastChar(runs, { run: 1, char: 2 })).toEqual({ run: 0, char: 1 });
  });

  test("a page range runs from the first to the last selected character", () => {
    const runs = [run("hello ", 0), run("world", 60, 20)];
    const range = pageRange(4, runs, { run: 0, char: 1 }, { run: 1, char: 3 });
    expect(range).toEqual({ pageIndex: 4, from: { run: 0, offset: 1 }, to: { run: 1, offset: 3 } });
    expect(pageRange(0, runs, { run: 0, char: 5 }, { run: 0, char: 6 })).toBeNull();
  });
});

describe("dates and hits", () => {
  test("PDF dates with and without a zone", () => {
    expect(parsePdfDate("D:20261217143000Z")?.toISOString()).toBe("2026-12-17T14:30:00.000Z");
    expect(parsePdfDate("D:20261217143000+01'00'")?.toISOString()).toBe("2026-12-17T13:30:00.000Z");
    expect(parsePdfDate("yesterday")).toBeNull();
    expect(formatPdfDate("not a date")).toBe("not a date");
  });

  test("the smallest annotation under a point wins", () => {
    const big = { id: "big", rect: { x: 0, y: 0, width: 100, height: 100 } };
    const small = { id: "small", rect: { x: 40, y: 40, width: 10, height: 10 } };
    expect(hitAnnotation([small, big], { x: 45, y: 45 })?.id).toBe("small");
    expect(hitAnnotation([small, big], { x: 5, y: 5 })?.id).toBe("big");
    expect(hitAnnotation([small], { x: 90, y: 90 })).toBeUndefined();
  });
});
