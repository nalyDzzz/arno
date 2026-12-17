// SPDX-License-Identifier: GPL-3.0-or-later
// From a text selection on screen to the page points the engine's
// getSelection takes. Each page the selection touches gets the middle of its
// first and last selected character; the engine returns exact quads for the
// characters between them.
import type { Point, TextRun } from "../lib/api/types";
import { textLayerInfo } from "../viewer/textSelection";

/** A character in a page's runs. */
export interface CharRef {
  run: number;
  char: number;
}

/** The middle of a character, from the run's box (the text layer's estimate). */
export function charPoint(run: TextRun, char: number): Point {
  const length = Math.max(1, run.text.length);
  const u = (run.width * (Math.min(char, length - 1) + 0.5)) / length;
  const v = run.height / 2;
  const radians = (run.angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: run.x + u * cos - v * sin, y: run.y + u * sin + v * cos };
}

function visible(run: TextRun) {
  return run.text.trimEnd().length;
}

/** The first non-blank character at or after `ref`, or null. */
export function firstChar(runs: readonly TextRun[], ref: CharRef): CharRef | null {
  for (let r = ref.run; r < runs.length; r++) {
    const text = runs[r]!.text;
    for (let c = r === ref.run ? ref.char : 0; c < visible(runs[r]!); c++) {
      if (text[c]!.trim()) return { run: r, char: c };
    }
  }
  return null;
}

/** The last non-blank character before `ref` (exclusive), or null. */
export function lastChar(runs: readonly TextRun[], ref: CharRef): CharRef | null {
  for (let r = Math.min(ref.run, runs.length - 1); r >= 0; r--) {
    const text = runs[r]!.text;
    const end = r === ref.run ? Math.min(ref.char, visible(runs[r]!)) : visible(runs[r]!);
    for (let c = end - 1; c >= 0; c--) {
      if (text[c]!.trim()) return { run: r, char: c };
    }
  }
  return null;
}

/** The selected span of one page: from and to are inclusive characters. */
export interface PageRange {
  pageIndex: number;
  from: Point;
  to: Point;
}

/**
 * The page-point ends of a selection on one page, given where it starts and
 * ends among the page's runs (`end` exclusive). Null when nothing but blanks
 * is selected.
 */
export function pageRange(
  pageIndex: number,
  runs: readonly TextRun[],
  start: CharRef,
  end: CharRef,
): PageRange | null {
  const first = firstChar(runs, start);
  const last = lastChar(runs, end);
  if (!first || !last) return null;
  if (last.run < first.run || (last.run === first.run && last.char < first.char)) return null;
  return {
    pageIndex,
    from: charPoint(runs[first.run]!, first.char),
    to: charPoint(runs[last.run]!, last.char),
  };
}

// ------------------------------------------------------------ DOM side

function spansOf(layer: HTMLElement) {
  return [...layer.querySelectorAll<HTMLElement>(":scope > span")];
}

/** A range boundary as a run and character in its text layer. */
function boundary(layer: HTMLElement, node: Node, offset: number): CharRef {
  const spans = spansOf(layer);
  const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : (node as Element);
  const span = element?.closest("span");
  if (span && span.parentElement === layer) {
    const run = spans.indexOf(span as HTMLElement);
    return { run, char: node.nodeType === Node.TEXT_NODE ? offset : offset === 0 ? 0 : (span.textContent?.length ?? 0) };
  }
  // A boundary between the layer's children: the span at or after it.
  if (node === layer) {
    const children = [...layer.childNodes].slice(0, offset);
    const before = children.filter((child) => child instanceof HTMLElement && child.tagName === "SPAN").length;
    return { run: before, char: 0 };
  }
  return { run: spans.length, char: 0 };
}

/**
 * The selected ranges, one per page, of the current window selection in the
 * viewer's text layers. Pages between the ends are selected whole.
 */
export function selectedPageRanges(selection: Selection | null = window.getSelection()): PageRange[] {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  const layers = [...document.querySelectorAll<HTMLElement>("[data-viewer] [data-text-layer]")].filter((layer) =>
    range.intersectsNode(layer),
  );
  const result: PageRange[] = [];
  for (const layer of layers) {
    const info = textLayerInfo(layer);
    const page = layer.closest<HTMLElement>("[data-page]");
    if (!info || !page) continue;
    const runs = info.text.runs;
    const startsHere = layer.contains(range.startContainer);
    const endsHere = layer.contains(range.endContainer);
    const start = startsHere ? boundary(layer, range.startContainer, range.startOffset) : { run: 0, char: 0 };
    const end = endsHere ? boundary(layer, range.endContainer, range.endOffset) : { run: runs.length, char: 0 };
    const pageRangeValue = pageRange(Number(page.dataset.page), runs, start, end);
    if (pageRangeValue) result.push(pageRangeValue);
  }
  return result;
}
