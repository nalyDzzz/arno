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
  tileKey,
  type PagePlan,
} from "./plan";
import { RenderQueue, type RenderJob } from "./renderQueue";
import type { Rect } from "./tiles";

const same = (a: number, b: number) => Math.abs(a - b) < 1e-6;

interface Drawn {
  key: string;
  scale: number;
}

/** Whether `next` should replace what a canvas shows, given the target scale. */
export function shouldRedraw(drawn: Drawn | undefined, next: Drawn, target: number | undefined) {
  if (!drawn) return true;
  if (drawn.key === next.key) return false;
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

function paintCanvas(canvas: HTMLCanvasElement, bitmap: ImageBitmap, width?: number, height?: number) {
  canvas.width = width ?? bitmap.width;
  canvas.height = height ?? bitmap.height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) return;
  context.imageSmoothingQuality = "high";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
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
}

export class ViewRenderer {
  private mounted = new Map<number, MountedPage>();
  private plans = new Map<number, PagePlan>();
  private prefix: string;
  private thumbs: string;
  private onFailure?: RendererOptions["onFailure"];
  private isBroken?: RendererOptions["isBroken"];
  readonly queue: RenderQueue<ImageBitmap>;

  constructor(docId: string, options: RendererOptions = {}) {
    this.onFailure = options.onFailure;
    this.isBroken = options.isBroken;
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
    const entry: CacheEntry<ImageBitmap> | undefined =
      pageCache.best(pageGroup(this.prefix, pageIndex), target ?? Number.POSITIVE_INFINITY) ??
      thumbCache.best(pageGroup(this.thumbs, pageIndex), 0);
    if (entry && shouldRedraw(page.drawn, entry, target)) {
      paintCanvas(page.base, entry.bitmap);
      page.drawn = { key: entry.key, scale: entry.scale };
    }
    this.syncTiles(pageIndex, page, plan);
  }

  private syncTiles(pageIndex: number, page: MountedPage, plan: PagePlan | undefined) {
    if (!plan) return;
    const wanted = plan.tiled ? plan.tiles : [];
    const wantedKeys = new Set<string>();
    let complete = true;
    for (const tile of wanted) {
      const key = tileKey(this.prefix, pageIndex, plan.scale, tile.key);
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
    const baseSharp = plan.tiled || (page.drawn !== undefined && same(page.drawn.scale, plan.baseScale));
    if (!complete || !baseSharp) return;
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
  readonly queue: RenderQueue<ImageBitmap>;

  constructor(docId: string, options: RendererOptions = {}) {
    this.isBroken = options.isBroken;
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
    );
    this.scales = new Map(jobs.map((job) => [job.pageIndex, job.scale]));
    const needed = jobs.filter((job: RenderJob) => {
      const main = pageCache.best(pageGroup(this.main, job.pageIndex), job.scale);
      return !main || main.scale < job.scale;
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
    const own = thumbCache.best(pageGroup(this.prefix, pageIndex), scale);
    const main = pageCache.best(pageGroup(this.main, pageIndex), scale);
    const entry =
      own && same(own.scale, scale) ? own : main && main.scale >= scale ? main : (own ?? main);
    if (!entry || !shouldRedraw(thumb.drawn, entry, scale)) return;
    const width = Math.max(1, Math.round(entry.bitmap.width * (scale / entry.scale)));
    const height = Math.max(1, Math.round(entry.bitmap.height * (scale / entry.scale)));
    paintCanvas(thumb.canvas, entry.bitmap, width, height);
    thumb.drawn = { key: entry.key, scale: entry.scale >= scale ? scale : entry.scale };
  }
}
