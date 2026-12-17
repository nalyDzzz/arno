// SPDX-License-Identifier: GPL-3.0-or-later
// Annotate tools (DESIGN.md 2.3): what each one makes, which options it
// shows, and the colors it offers. The palette values are the annotation
// tokens in tokens.css (a test keeps them in step), written into the PDF.
import {
  ArrowUpRight,
  Circle,
  Highlighter,
  Minus,
  MousePointer2,
  PenLine,
  Signature,
  Square,
  StickyNote,
  Strikethrough,
  Type,
  Underline,
  Waves,
  type LucideIcon,
} from "lucide-react";
import type { AnnotationSubtype, Color } from "../lib/api/types";

export type AnnotTool =
  | "select"
  | "highlight"
  | "underline"
  | "squiggly"
  | "strikeout"
  | "note"
  | "pen"
  | "rectangle"
  | "ellipse"
  | "line"
  | "arrow"
  | "textbox"
  | "signature";

export type MarkupTool = "highlight" | "underline" | "squiggly" | "strikeout";
export type ShapeTool = "rectangle" | "ellipse" | "line" | "arrow";
export type StyledTool = Exclude<AnnotTool, "select" | "signature">;
export type StyleOption = "color" | "opacity" | "strokeWidth" | "fontSize";

export interface Swatch {
  name: string;
  hex: string;
}

export const HIGHLIGHT_COLORS: readonly Swatch[] = [
  { name: "Yellow", hex: "#ffe14d" },
  { name: "Green", hex: "#86dc6f" },
  { name: "Blue", hex: "#74c2ff" },
  { name: "Pink", hex: "#ff94c8" },
  { name: "Orange", hex: "#ffad57" },
  { name: "Purple", hex: "#bfa1ff" },
];

export const INK_COLORS: readonly Swatch[] = [
  { name: "Black", hex: "#1a1b1e" },
  { name: "Red", hex: "#d13438" },
  { name: "Blue", hex: "#0f5fc2" },
  { name: "Green", hex: "#107c41" },
];

export function hexToColor(hex: string): Color {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

export function colorToHex([r, g, b]: Color) {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export function colorCss(color: Color, opacity = 1) {
  return opacity >= 1 ? `rgb(${color.join(" ")})` : `rgb(${color.join(" ")} / ${opacity})`;
}

export function sameColor(a: Color, b: Color) {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/** A color's name in the palette, for labels ("Yellow"), or its hex value. */
export function colorName(color: Color) {
  const hex = colorToHex(color);
  return [...HIGHLIGHT_COLORS, ...INK_COLORS].find((swatch) => swatch.hex === hex)?.name ?? hex;
}

export interface ToolInfo {
  label: string;
  icon: LucideIcon;
  /** Shortcut in Annotate mode (DESIGN.md 3). */
  key?: string;
  subtype?: AnnotationSubtype;
  palette: readonly Swatch[];
  options: readonly StyleOption[];
}

export const TOOLS: Record<AnnotTool, ToolInfo> = {
  select: { label: "Select", icon: MousePointer2, key: "V", palette: [], options: [] },
  highlight: {
    label: "Highlight",
    icon: Highlighter,
    key: "H",
    subtype: "Highlight",
    palette: HIGHLIGHT_COLORS,
    options: ["color", "opacity"],
  },
  underline: {
    label: "Underline",
    icon: Underline,
    key: "U",
    subtype: "Underline",
    palette: INK_COLORS,
    options: ["color", "opacity", "strokeWidth"],
  },
  squiggly: {
    label: "Squiggly underline",
    icon: Waves,
    subtype: "Squiggly",
    palette: INK_COLORS,
    options: ["color", "opacity", "strokeWidth"],
  },
  strikeout: {
    label: "Strikeout",
    icon: Strikethrough,
    key: "K",
    subtype: "StrikeOut",
    palette: INK_COLORS,
    options: ["color", "opacity", "strokeWidth"],
  },
  note: { label: "Note", icon: StickyNote, key: "N", subtype: "Text", palette: HIGHLIGHT_COLORS, options: ["color"] },
  pen: {
    label: "Pen",
    icon: PenLine,
    key: "P",
    subtype: "Ink",
    palette: INK_COLORS,
    options: ["color", "strokeWidth", "opacity"],
  },
  rectangle: {
    label: "Rectangle",
    icon: Square,
    key: "R",
    subtype: "Square",
    palette: INK_COLORS,
    options: ["color", "strokeWidth", "opacity"],
  },
  ellipse: {
    label: "Ellipse",
    icon: Circle,
    key: "O",
    subtype: "Circle",
    palette: INK_COLORS,
    options: ["color", "strokeWidth", "opacity"],
  },
  line: {
    label: "Line",
    icon: Minus,
    key: "L",
    subtype: "Line",
    palette: INK_COLORS,
    options: ["color", "strokeWidth", "opacity"],
  },
  arrow: {
    label: "Arrow",
    icon: ArrowUpRight,
    key: "A",
    subtype: "Line",
    palette: INK_COLORS,
    options: ["color", "strokeWidth", "opacity"],
  },
  textbox: {
    label: "Text box",
    icon: Type,
    key: "T",
    subtype: "FreeText",
    palette: INK_COLORS,
    options: ["color", "fontSize"],
  },
  signature: { label: "Signature", icon: Signature, key: "S", subtype: "Stamp", palette: [], options: [] },
};

export const MARKUP_TOOLS: readonly MarkupTool[] = ["highlight", "underline", "squiggly", "strikeout"];
export const SHAPE_TOOLS: readonly ShapeTool[] = ["rectangle", "ellipse", "line", "arrow"];

export function isMarkupTool(tool: AnnotTool): tool is MarkupTool {
  return (MARKUP_TOOLS as readonly string[]).includes(tool);
}

export function isShapeTool(tool: AnnotTool): tool is ShapeTool {
  return (SHAPE_TOOLS as readonly string[]).includes(tool);
}

export interface ToolStyle {
  color: Color;
  /** 0.1 to 1. */
  opacity: number;
  /** Points. */
  strokeWidth: number;
  /** Points. */
  fontSize: number;
}

export const STROKE_WIDTHS = [0.5, 1, 2, 3, 4, 6, 8, 12] as const;
export const FONT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48, 72] as const;
export const OPACITIES = [1, 0.75, 0.5, 0.25] as const;

const ink = (strokeWidth: number, hex = INK_COLORS[1]!.hex): ToolStyle => ({
  color: hexToColor(hex),
  opacity: 1,
  strokeWidth,
  fontSize: 12,
});

export const DEFAULT_STYLES: Record<StyledTool, ToolStyle> = {
  highlight: { color: hexToColor(HIGHLIGHT_COLORS[0]!.hex), opacity: 1, strokeWidth: 1, fontSize: 12 },
  underline: ink(1, INK_COLORS[2]!.hex),
  squiggly: ink(1),
  strikeout: ink(1),
  note: { color: hexToColor(HIGHLIGHT_COLORS[0]!.hex), opacity: 1, strokeWidth: 1, fontSize: 12 },
  pen: ink(2, INK_COLORS[2]!.hex),
  rectangle: ink(2),
  ellipse: ink(2),
  line: ink(2),
  arrow: ink(2),
  textbox: ink(1, INK_COLORS[0]!.hex),
};

const clamp = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

function isColor(value: unknown): value is Color {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255)
  );
}

/** Keeps only valid saved styles; anything else falls back to the defaults. */
export function sanitizeStyles(saved: unknown): Record<StyledTool, ToolStyle> {
  const source = (saved && typeof saved === "object" ? saved : {}) as Record<string, Partial<ToolStyle>>;
  const result = {} as Record<StyledTool, ToolStyle>;
  for (const tool of Object.keys(DEFAULT_STYLES) as StyledTool[]) {
    const fallback = DEFAULT_STYLES[tool];
    const value = source[tool] ?? {};
    result[tool] = {
      color: isColor(value.color) ? value.color : fallback.color,
      opacity: clamp(value.opacity, 0.1, 1, fallback.opacity),
      strokeWidth: clamp(value.strokeWidth, 0.5, 12, fallback.strokeWidth),
      fontSize: clamp(value.fontSize, 6, 72, fallback.fontSize),
    };
  }
  return result;
}

/** The tool whose options edit an existing annotation of this subtype. */
export function toolForAnnotation(annotation: {
  subtype: string;
  lineEndings?: [string, string];
}): StyledTool | null {
  switch (annotation.subtype) {
    case "Highlight":
      return "highlight";
    case "Underline":
      return "underline";
    case "Squiggly":
      return "squiggly";
    case "StrikeOut":
      return "strikeout";
    case "Text":
      return "note";
    case "Ink":
      return "pen";
    case "Square":
      return "rectangle";
    case "Circle":
      return "ellipse";
    case "Line":
      return annotation.lineEndings?.some((ending) => ending !== "None") ? "arrow" : "line";
    case "FreeText":
      return "textbox";
    default:
      return null;
  }
}

/** Readable name of an annotation's kind, for lists and labels. */
export function annotationKind(annotation: { subtype: string; lineEndings?: [string, string] }): string {
  if (annotation.subtype === "Stamp") return "Stamp";
  const tool = toolForAnnotation(annotation);
  if (tool) return TOOLS[tool].label;
  return annotation.subtype.replace(/([a-z])([A-Z])/g, "$1 $2");
}
