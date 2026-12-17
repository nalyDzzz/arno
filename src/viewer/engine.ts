// SPDX-License-Identifier: GPL-3.0-or-later
// Shared rendering state: bitmap caches, generation counters per document
// view, and the fetcher that turns render calls into ImageBitmaps.
import { renderPage } from "../lib/api";
import { BitmapCache } from "./bitmapCache";
import { GenerationSource, type Fetcher, type ViewName } from "./renderQueue";

/** Page and tile bitmaps of the main views, all tabs together. */
export const pageCache = new BitmapCache<ImageBitmap>(192 * 1024 * 1024);
/** Thumbnails, kept apart so scrolling the strip never evicts pages. */
export const thumbCache = new BitmapCache<ImageBitmap>(48 * 1024 * 1024);

/**
 * The engine keeps one generation counter per document view: the page view
 * (`main`) and the thumbnail strip (`thumbs`) cancel only their own work.
 * Counters live here, outside React, for as long as the document is open, so
 * a remounted viewer or a tab switch continues where the last one stopped.
 * New counters start at a clock value, so even one recreated by a module
 * reload starts above what the engine has seen.
 */
const generations = new Map<string, GenerationSource>();

export function generationFor(docId: string, view: ViewName) {
  const key = `${docId}/${view}`;
  let source = generations.get(key);
  if (!source) generations.set(key, (source = GenerationSource.seeded()));
  return source;
}

export function mainPrefix(docId: string) {
  return `${docId}/main`;
}

export function thumbPrefix(docId: string) {
  return `${docId}/thumbs`;
}

export const fetchBitmap: Fetcher<ImageBitmap> = (call, signal) =>
  renderPage(
    {
      docId: call.docId,
      pageIndex: call.pageIndex,
      scale: call.scale,
      generation: call.generation,
      view: call.view,
      tile: call.tile,
      revision: call.revision,
    },
    signal,
  );

const forgetters = new Set<(docId: string) => void>();

/** Per-document caches elsewhere (text, links, outline) register to be dropped too. */
export function onForgetDocument(forget: (docId: string) => void) {
  forgetters.add(forget);
  return () => forgetters.delete(forget);
}

/** Drops every bitmap, counter and cache of a closed or lost document. */
export function forgetDocument(docId: string) {
  forgetters.forEach((forget) => forget(docId));
  const prefix = `${docId}/`;
  pageCache.deleteWhere((entry) => entry.key.startsWith(prefix));
  thumbCache.deleteWhere((entry) => entry.key.startsWith(prefix));
  for (const key of [...generations.keys()]) {
    if (key === docId || key.startsWith(prefix)) generations.delete(key);
  }
}
