// SPDX-License-Identifier: GPL-3.0-or-later
// Draws cached and incoming bitmaps into the canvases of mounted pages and
// thumbnails. React mounts the elements; these classes paint them, so a
// finished render never causes a React update.
import type { CacheEntry } from "./bitmapCache";
import {
  fetchBitmap,
  generationFor,
  mainPrefix,
  pageCache,
  thumbCache,
  thumbPrefix,
} from "./engine";
import type { Layout, PageSize, Rotation } from "./layout";
import {
  pageGroup,
  planMain,
  planThumbnails,
  tileGroup,
  tileKey,
  type PagePlan,
} from "./plan";
import { RenderQueue, type RenderJob } from "./renderQueue";
import type { Rect } from "./tiles";

const same = (a: number, b: number) => Math.abs(a - b) < 1e-6;

interface Drawn {
  key: string;
  scale: number;
  /** Page revision of the drawn bitmap; absent means 0. */
  revision?: number;
}

/**
 * Whether `next` should replace what a canvas shows, given the target scale.
 * A newer page revision always wins, whatever its scale: an edit must show.
 */
export function shouldRedraw(drawn: Drawn | undefined, next: Drawn, target: number | undefined) {
  if (!drawn) return true;
  if (drawn.key === next.key) return false;
  const drawnRevision = drawn.revision ?? 0;
  const nextRevision = next.revision ?? 0;
  if (nextRevision !== drawnRevision) return nextRevision > drawnRevision;
  if (target !== undefined) {
    if (same(next.scale, target) && !same(drawn.scale, target)) return true;
    if (same(drawn.scale, target)) return false;
  }
  return next.scale > drawn.scale;
}

function release(canvas: HTMLCanvasElement) {
  // Frees the backing store now instead of at garbage collection.
  canvas.width = 0;
  canvas.height = 0;
}

/**
 * Draws a bitmap at `width` x `height`. A `turn` (a page rotated in Organize
 * whose new render has not arrived) draws it turned clockwise, so the canvas
 * takes the page's new shape at once.
 */
function paintCanvas(
  canvas: HTMLCanvasElement,
  bitmap: ImageBitmap,
  width = bitmap.width,
  height = bitmap.height,
  turn = 0,
) {
  const quarter = turn % 180 !== 0;
  canvas.width = quarter ? height : width;
  canvas.height = quarter ? width : height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) return;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  if (!turn) {
    context.drawImage(bitmap, 0, 0, width, height);
    return;
  }
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((turn * Math.PI) / 180);
  context.drawImage(bitmap, -width / 2, -height / 2, width, height);
  context.setTransform(1, 0, 0, 1, 0, 0);
}

interface MountedPage {
  base: HTMLCanvasElement;
  tiles: HTMLElement;
  drawn?: Drawn;
  tileCanvases: Map<string, HTMLCanvasElement>;
}

export interface ViewUpdate {
  layout: Layout;
  pages: readonly PageSize[];
  range: [number, number];
  viewport: Rect;
  settled: boolean;
}

export interface RendererOptions {
  /** A render failed for a reason other than cancellation. */
  onFailure?: (pageIndex: number, error: unknown) => void;
  /** Pages that show a placeholder and are never requested. */
  isBroken?: (pageIndex: number) => boolean;
  /** Current revision of a page (edits bump it); 0 when unedited. */
  revisionOf?: (pageIndex: number) => number;
}

/** The entry to draw: the current revision from either cache, else the newest stale one. */
function pickEntry(
  main: CacheEntry<ImageBitmap> | undefined,
  thumb: CacheEntry<ImageBitmap> | undefined,
  revision: number,
) {
  if (main?.revision === revision) return main;
  if (thumb?.revision === revision) return thumb;
  if (main && thumb) return main.revision >= thumb.revision ? main : thumb;
  return main ?? thumb;
}

export class ViewRenderer {
  private mounted = new Map<number, MountedPage>();
  private plans = new Map<number, PagePlan>();
  private prefix: string;
  private thumbs: string;
  private onFailure?: RendererOptions["onFailure"];
  private isBroken?: RendererOptions["isBroken"];
  private revisionOf: (pageIndex: number) => number;
  readonly queue: RenderQueue<ImageBitmap>;

  constructor(docId: string, options: RendererOptions = {}) {
    this.onFailure = options.onFailure;
    this.isBroken = options.isBroken;
    this.revisionOf = options.revisionOf ?? (() => 0);
    this.prefix = mainPrefix(docId);
    this.thumbs = thumbPrefix(docId);
    this.queue = new RenderQueue({
      docId,
      view: "main",
      generations: generationFor(docId, "main"),
      cache: pageCache,
      fetcher: fetchBitmap,
      maxInFlight: 2,
      onReady: (job) => this.paint(job.pageIndex),
      onError: (job, error) => this.onFailure?.(job.pageIndex, error),
    });
  }

  attach(pageIndex: number, base: HTMLCanvasElement, tiles: HTMLElement) {
    this.mounted.set(pageIndex, { base, tiles, tileCanvases: new Map() });
    this.paint(pageIndex);
  }

  detach(pageIndex: number) {
    const page = this.mounted.get(pageIndex);
    if (!page) return;
    release(page.base);
    for (const canvas of page.tileCanvases.values()) {
      release(canvas);
      canvas.remove();
    }
    this.mounted.delete(pageIndex);
  }

  update(update: ViewUpdate) {
    const { plans, jobs } = planMain({
      ...update,
      prefix: this.prefix,
      hasAny: (index) =>
        pageCache.inGroup(pageGroup(this.prefix, index)).length > 0 ||
        thumbCache.inGroup(pageGroup(this.thumbs, index)).length > 0,
      isBroken: this.isBroken,
      revisionOf: this.revisionOf,
      msPerMegapixel: this.queue.msPerMegapixel,
    });
    if (plans.length) this.plans = new Map(plans.map((plan) => [plan.pageIndex, plan]));
    this.queue.update(jobs);
    for (const index of this.mounted.keys()) this.paint(index);
  }

  /** Try failed pages again (the user pressed "Try again" or zoomed). */
  retry() {
    this.queue.resetFailures();
  }

  resume() {
    this.queue.resume();
  }

  dispose() {
    this.queue.dispose();
    for (const index of [...this.mounted.keys()]) this.detach(index);
  }

  private paint(pageIndex: number) {
    const page = this.mounted.get(pageIndex);
    if (!page) return;
    const plan = this.plans.get(pageIndex);
    const target = plan?.baseScale;
    const revision = this.revisionOf(pageIndex);
    const group = pageGroup(this.prefix, pageIndex);
    const entry = pickEntry(
      pageCache.best(group, target ?? Number.POSITIVE_INFINITY, revision),
      thumbCache.best(pageGroup(this.thumbs, pageIndex), 0, revision),
      revision,
    );
    if (entry && shouldRedraw(page.drawn, entry, target)) {
      paintCanvas(page.base, entry.bitmap, undefined, undefined, entry.turn);
      page.drawn = { key: entry.key, scale: entry.scale, revision: entry.revision };
    }
    // Once the edited page shows at its sharp scale, older revisions are useless.
    if (revision > 0 && page.drawn?.revision === revision && target !== undefined && same(page.drawn.scale, target)) {
      pageCache.pruneOlder(group, revision);
    }
    this.syncTiles(pageIndex, page, plan, revision);
  }

  private syncTiles(pageIndex: number, page: MountedPage, plan: PagePlan | undefined, revision: number) {
    if (!plan) return;
    const wanted = plan.tiled ? plan.tiles : [];
    const wantedKeys = new Set<string>();
    let complete = true;
    for (const tile of wanted) {
      const key = tileKey(this.prefix, pageIndex, plan.scale, tile.key, revision);
      wantedKeys.add(key);
      if (page.tileCanvases.has(key)) continue;
      const entry = pageCache.get(key);
      if (!entry) {
        complete = false;
        continue;
      }
      const canvas = document.createElement("canvas");
      paintCanvas(canvas, entry.bitmap);
      const { width, height } = plan.device;
      canvas.style.left = `${(tile.x / width) * 100}%`;
      canvas.style.top = `${(tile.y / height) * 100}%`;
      canvas.style.width = `${(tile.width / width) * 100}%`;
      canvas.style.height = `${(tile.height / height) * 100}%`;
      page.tiles.append(canvas);
      page.tileCanvases.set(key, canvas);
    }
    const baseSharp =
      plan.tiled ||
      (page.drawn !== undefined && same(page.drawn.scale, plan.baseScale) && (page.drawn.revision ?? 0) === revision);
    if (!complete || !baseSharp) return;
    if (revision > 0) pageCache.pruneOlder(tileGroup(this.prefix, pageIndex), revision);
    // Everything wanted is on screen: drop tiles of other zooms and far areas.
    for (const [key, canvas] of page.tileCanvases) {
      if (wantedKeys.has(key)) continue;
      release(canvas);
      canvas.remove();
      page.tileCanvases.delete(key);
    }
  }
}

interface MountedThumb {
  canvas: HTMLCanvasElement;
  drawn?: Drawn;
}

export interface ThumbUpdate {
  pages: readonly PageSize[];
  rotation: Rotation;
  range: [number, number];
  boxWidth: number;
  dpr: number;
  focus: number;
}

/**
 * Thumbnail strip painter. A page the main view already rendered is drawn
 * from that bitmap instead of asking the engine again.
 */
export class ThumbRenderer {
  private mounted = new Map<number, MountedThumb>();
  private scales = new Map<number, number>();
  private prefix: string;
  private main: string;
  private isBroken?: RendererOptions["isBroken"];
  private revisionOf: (pageIndex: number) => number;
  readonly queue: RenderQueue<ImageBitmap>;

  constructor(docId: string, options: RendererOptions = {}) {
    this.isBroken = options.isBroken;
    this.revisionOf = options.revisionOf ?? (() => 0);
    this.prefix = thumbPrefix(docId);
    this.main = mainPrefix(docId);
    this.queue = new RenderQueue({
      docId,
      view: "thumbs",
      generations: generationFor(docId, "thumbs"),
      cache: thumbCache,
      fetcher: fetchBitmap,
      maxInFlight: 2,
      retryDelay: 150,
      onReady: (job) => this.paint(job.pageIndex),
      onError: (job, error) => options.onFailure?.(job.pageIndex, error),
    });
  }

  attach(pageIndex: number, canvas: HTMLCanvasElement) {
    this.mounted.set(pageIndex, { canvas });
    this.paint(pageIndex);
  }

  detach(pageIndex: number) {
    const thumb = this.mounted.get(pageIndex);
    if (thumb) release(thumb.canvas);
    this.mounted.delete(pageIndex);
  }

  update(update: ThumbUpdate) {
    const jobs = planThumbnails(
      this.prefix,
      update.pages,
      update.rotation,
      update.range,
      update.boxWidth,
      update.dpr,
      update.focus,
      this.isBroken,
      this.revisionOf,
    );
    this.scales = new Map(jobs.map((job) => [job.pageIndex, job.scale]));
    const needed = jobs.filter((job: RenderJob) => {
      const revision = job.revision ?? 0;
      const main = pageCache.best(pageGroup(this.main, job.pageIndex), job.scale, revision);
      return !main || main.scale < job.scale || main.revision !== revision;
    });
    this.queue.update(needed);
    for (const index of this.mounted.keys()) this.paint(index);
  }

  resume() {
    this.queue.resume();
  }

  dispose() {
    this.queue.dispose();
    for (const index of [...this.mounted.keys()]) this.detach(index);
  }

  private paint(pageIndex: number) {
    const thumb = this.mounted.get(pageIndex);
    const scale = this.scales.get(pageIndex);
    if (!thumb || scale === undefined) return;
    const revision = this.revisionOf(pageIndex);
    const group = pageGroup(this.prefix, pageIndex);
    const own = thumbCache.best(group, scale, revision);
    const main = pageCache.best(pageGroup(this.main, pageIndex), scale, revision);
    const ownCurrent = own?.revision === revision ? own : undefined;
    const mainCurrent = main?.revision === revision ? main : undefined;
    const entry =
      ownCurrent && same(ownCurrent.scale, scale)
        ? ownCurrent
        : mainCurrent && mainCurrent.scale >= scale
          ? mainCurrent
          : (ownCurrent ?? mainCurrent ?? pickEntry(main, own, revision));
    if (!entry || !shouldRedraw(thumb.drawn, entry, scale)) return;
    const width = Math.max(1, Math.round(entry.bitmap.width * (scale / entry.scale)));
    const height = Math.max(1, Math.round(entry.bitmap.height * (scale / entry.scale)));
    paintCanvas(thumb.canvas, entry.bitmap, width, height, entry.turn);
    thumb.drawn = {
      key: entry.key,
      scale: entry.scale >= scale ? scale : entry.scale,
      revision: entry.revision,
    };
    if (revision > 0 && entry.revision === revision) thumbCache.pruneOlder(group, revision);
  }
}
