// SPDX-License-Identifier: GPL-3.0-or-later
// Makes native selection behave over absolutely positioned text spans.
//
// 1. Extending: over empty page space the browser hits the text layer's
//    background and jumps the selection to the layer's start or end. As in
//    PDF.js, an "end of content" element covers the layer behind the spans
//    while selecting, and is moved right after (or before) the span being
//    selected, so the jump is limited to that span.
// 2. Starting: a press on empty page space has no text under it, so the
//    browser picks an arbitrary caret. Recto places the caret at the nearest
//    run (textHit.ts) and extends the selection itself until release.
import { boxToPage, nearestRun } from "./textHit";
import type { Rotation } from "./layout";
import type { PreparedText } from "./textMeasure";

export const SELECTING = "selecting";

/** Data the selection code needs from a mounted text layer. */
export interface TextLayerInfo {
  text: PreparedText;
  end: HTMLElement;
}

const layers = new WeakMap<HTMLElement, TextLayerInfo>();

export function registerTextLayer(element: HTMLElement, info: TextLayerInfo) {
  layers.set(element, info);
  return () => layers.delete(element);
}

/** What a mounted text layer shows (markup from a selection, textRange.ts). */
export function textLayerInfo(element: HTMLElement): TextLayerInfo | undefined {
  return layers.get(element);
}

function mountedLayers(root: ParentNode = document) {
  return [...root.querySelectorAll<HTMLElement>("[data-text-layer]")];
}

function reset(layer: HTMLElement) {
  const info = layers.get(layer);
  if (info && layer.lastChild !== info.end) layer.append(info.end);
  layer.classList.remove(SELECTING);
}

interface Caret {
  node: Node;
  offset: number;
}

/** The caret nearest to a screen point among the mounted text layers. */
function caretNear(scroller: HTMLElement, clientX: number, clientY: number): Caret | null {
  // Over a character the browser knows best.
  const under = document.elementFromPoint(clientX, clientY);
  if (isOverText(under) && typeof document.caretPositionFromPoint === "function") {
    const position = document.caretPositionFromPoint(clientX, clientY);
    if (position && under!.contains(position.offsetNode)) {
      return { node: position.offsetNode, offset: position.offset };
    }
  }
  const rotation = Number(scroller.dataset.rotation ?? 0) as Rotation;
  let best: { layer: HTMLElement; distance: number } | null = null;
  for (const layer of mountedLayers(scroller)) {
    const rect = layer.getBoundingClientRect();
    const dx = Math.max(rect.left - clientX, 0, clientX - rect.right);
    const dy = Math.max(rect.top - clientY, 0, clientY - rect.bottom);
    const distance = Math.hypot(dx, dy);
    if (!best || distance < best.distance) best = { layer, distance };
  }
  if (!best) return null;
  const layer = best.layer;
  const info = layers.get(layer);
  if (!info) return null;
  const rect = layer.getBoundingClientRect();
  const quarter = rotation === 90 || rotation === 270;
  const surfaceWidth = quarter ? rect.height : rect.width;
  const surfaceHeight = quarter ? rect.width : rect.height;
  const scale = Number.parseFloat(getComputedStyle(layer).getPropertyValue("--s")) || 1;
  const point = boxToPage(
    clientX - rect.left,
    clientY - rect.top,
    rotation,
    surfaceWidth,
    surfaceHeight,
    scale,
  );
  const hit = nearestRun(info.text.runs, point.x, point.y);
  if (!hit) return null;
  const span = layer.querySelectorAll(":scope > span")[hit.run];
  const node = span?.firstChild;
  if (!node) return null;
  return { node, offset: Math.min(hit.offset, node.textContent?.length ?? 0) };
}

function isOverText(target: EventTarget | null) {
  return target instanceof HTMLElement && target.parentElement?.hasAttribute("data-text-layer") === true &&
    target.tagName === "SPAN";
}

/**
 * Installs the selection helpers on a viewer's scroll element. Returns the
 * cleanup. Only active with the Select tool (`data-tool="select"`).
 */
export function installTextSelection(scroller: HTMLElement): () => void {
  let pointerDown = false;
  let previous: Range | null = null;
  let dragging = false;

  const resetAll = () => mountedLayers(scroller).forEach(reset);

  const onMouseDown = (event: MouseEvent) => {
    pointerDown = true;
    if (event.button !== 0 || scroller.dataset.tool !== "select") return;
    // Annotation targets, handles and drawing surfaces own their presses.
    if ((event.target as HTMLElement | null)?.closest("[data-no-text-select]")) return;
    const layer = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-text-layer]");
    if (layer && isOverText(event.target)) {
      layer.classList.add(SELECTING);
      return;
    }
    // Empty page space, or a link over text (a drag from it selects; a click
    // still follows it, LinkLayer.tsx): place the caret ourselves.
    if (!(event.target as HTMLElement | null)?.closest("[data-page]")) return;
    const caret = caretNear(scroller, event.clientX, event.clientY);
    if (!caret) return;
    event.preventDefault();
    scroller.focus({ preventScroll: true });
    const selection = document.getSelection();
    if (!selection) return;
    if (event.shiftKey && selection.rangeCount > 0) selection.extend(caret.node, caret.offset);
    else selection.collapse(caret.node, caret.offset);
    dragging = true;
  };

  const onMouseMove = (event: MouseEvent) => {
    if (!dragging) return;
    if ((event.buttons & 1) === 0) {
      dragging = false;
      return;
    }
    const caret = caretNear(scroller, event.clientX, event.clientY);
    const selection = document.getSelection();
    if (caret && selection && selection.rangeCount > 0) selection.extend(caret.node, caret.offset);
  };

  const onMouseUp = () => {
    pointerDown = false;
    dragging = false;
    resetAll();
  };

  const onSelectionChange = () => {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0) {
      resetAll();
      previous = null;
      return;
    }
    const range = selection.getRangeAt(0);
    const active = new Set<HTMLElement>();
    for (const layer of mountedLayers(scroller)) {
      if (range.intersectsNode(layer)) {
        active.add(layer);
        layer.classList.add(SELECTING);
      } else {
        reset(layer);
      }
    }
    if (active.size === 0 || !pointerDown) {
      previous = range.cloneRange();
      return;
    }
    // Which end is moving: the start if the end stayed put.
    const modifyStart =
      previous !== null &&
      (range.compareBoundaryPoints(Range.END_TO_END, previous) === 0 ||
        range.compareBoundaryPoints(Range.START_TO_END, previous) === 0);
    let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
    if (anchor?.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode;
    if (anchor && !modifyStart && range.endOffset === 0) {
      // The end sits at the start of a node: keep the element before it.
      let node: Node | null = anchor;
      while (node && !node.previousSibling) node = node.parentNode;
      node = node?.previousSibling ?? null;
      while (node && node.childNodes.length === 0 && node.previousSibling) node = node.previousSibling;
      anchor = node;
    }
    const element = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
    const layer = element?.closest<HTMLElement>("[data-text-layer]");
    const info = layer ? layers.get(layer) : undefined;
    if (layer && info && element && element.parentElement === layer && element !== info.end) {
      layer.insertBefore(info.end, modifyStart ? element : element.nextSibling);
    }
    previous = range.cloneRange();
  };

  const onKeyUp = () => {
    if (!pointerDown) resetAll();
  };
  const onBlur = () => {
    pointerDown = false;
    dragging = false;
    resetAll();
  };

  scroller.addEventListener("mousedown", onMouseDown);
  window.addEventListener("mousemove", onMouseMove);
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("keyup", onKeyUp);
  window.addEventListener("blur", onBlur);
  document.addEventListener("selectionchange", onSelectionChange);
  return () => {
    scroller.removeEventListener("mousedown", onMouseDown);
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("selectionchange", onSelectionChange);
  };
}
