// SPDX-License-Identifier: GPL-3.0-or-later
// Pass DOM boundaries directly. Estimating page points from run width
// shifts selections on proportional text and counts trailing separators.
import type { SelectionEndpoint, TextRun } from "../lib/api/types";
import { textLayerInfo } from "../viewer/textSelection";

/** A character in a page's runs. */
export interface CharRef {
  run: number;
  char: number;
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

/** Each end is a pointer position or a caret between characters. */
export interface PageRange {
  pageIndex: number;
  from: SelectionEndpoint;
  to: SelectionEndpoint;
}

/**
 * The trimmed boundaries of a selection on one page, given where it starts and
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
    from: { run: first.run, offset: first.char },
    to: { run: last.run, offset: last.char + 1 },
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
