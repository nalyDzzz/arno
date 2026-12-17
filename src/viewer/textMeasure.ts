// SPDX-License-Identifier: GPL-3.0-or-later
// Measures text in the text layer's CSS fonts, once per page, so span
// placement (textLayout.ts) is independent of zoom.
import type { TextRun } from "../lib/api/types";
import {
  chooseFace,
  placeRun,
  spanStyle,
  type FontMetrics,
  type InkExtent,
} from "./textLayout";

/**
 * The contract has no font names, so each run is measured in a sans, a
 * serif and a monospace face, and the face whose natural width is closest
 * to the run's is used. Runs are stretched to their width either way; the
 * closer face keeps the characters inside a run where the page shows them.
 */
export const TEXT_LAYER_FACES = [
  'Arial, "Liberation Sans", sans-serif',
  '"Times New Roman", "Liberation Serif", serif',
  '"Courier New", "Liberation Mono", monospace',
] as const;
export const TEXT_LAYER_FONT = TEXT_LAYER_FACES[0];
const SIZE = 100;

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
let contexts: (Context | null)[] | undefined;
let metrics: FontMetrics[] | undefined;

function measuring(): (Context | null)[] {
  if (contexts) return contexts;
  contexts = TEXT_LAYER_FACES.map((face) => {
    const canvas =
      typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
    const context = canvas.getContext("2d") as Context | null;
    if (context) context.font = `${SIZE}px ${face}`;
    return context;
  });
  return contexts;
}

export function faceMetrics(): FontMetrics[] {
  if (metrics) return metrics;
  metrics = measuring().map((ctx) => {
    const m = ctx?.measureText("Hg");
    return m && m.fontBoundingBoxAscent > 0
      ? { ascent: m.fontBoundingBoxAscent / SIZE, descent: m.fontBoundingBoxDescent / SIZE }
      : { ascent: 0.905, descent: 0.212 };
  });
  return metrics;
}

function measureInk(ctx: Context | null, trimmed: string): InkExtent {
  if (!trimmed || !ctx) return { inkLeft: 0, inkRight: 0 };
  const m = ctx.measureText(trimmed);
  return { inkLeft: -m.actualBoundingBoxLeft / SIZE, inkRight: m.actualBoundingBoxRight / SIZE };
}

export interface PreparedSpan {
  text: string;
  eol: boolean;
  style: ReturnType<typeof spanStyle> & { fontFamily?: string };
}

export interface PreparedText {
  runs: readonly TextRun[];
  spans: readonly PreparedSpan[];
}

export function prepareText(runs: readonly TextRun[]): PreparedText {
  const fonts = faceMetrics();
  const ctxs = measuring();
  return {
    runs,
    spans: runs.map((run) => {
      const trimmed = run.text.trimEnd();
      const inks = ctxs.map((ctx) => measureInk(ctx, trimmed));
      const face = chooseFace(run, inks);
      const style: PreparedSpan["style"] = spanStyle(placeRun(run, inks[face]!, fonts[face]!));
      if (face !== 0) style.fontFamily = TEXT_LAYER_FACES[face];
      return { text: run.text, eol: run.eol, style };
    }),
  };
}
