// SPDX-License-Identifier: GPL-3.0-or-later
import type { BitmapCache, Bitmap, CacheEntry } from "./bitmapCache";
import type { Rect } from "./tiles";

export interface RenderJob {
  /** Cache key; unique per page, scale and tile. */
  key: string;
  /** Cache group (one page of one view) used to find fallbacks. */
  group: string;
  pageIndex: number;
  scale: number;
  tile?: Rect;
  /** Page revision; part of the key, so an edited page renders again. */
  revision?: number;
  /** "preview" renders are quick low-resolution passes shown first. */
  kind: "page" | "preview" | "tile";
}

export type ViewName = "main" | "thumbs";

export interface RenderCall {
  docId: string;
  pageIndex: number;
  scale: number;
  generation: number;
  view?: ViewName;
  tile?: Rect;
  revision?: number;
}

export type Fetcher<B extends Bitmap> = (call: RenderCall, signal: AbortSignal) => Promise<B>;

/**
 * Microseconds since the epoch, never decreasing within a page load. A
 * counter seeded from it after a remount starts above every generation an
 * earlier counter for the same document view sent, because bumps happen far
 * less often than once a microsecond.
 */
export function generationClock() {
  return Math.floor((performance.timeOrigin + performance.now()) * 1000);
}

/**
 * Generation counter the engine compares requests against. A newer
 * generation makes the engine drop every older pending or in-flight render
 * of the same document view. The engine only accepts a generation at or
 * above the highest it has seen, so a counter must never restart lower for
 * a document that is still open (ARCHITECTURE "Rendering transport").
 */
export class GenerationSource {
  constructor(
    public current = 1,
    private clock?: () => number,
  ) {}

  /** A counter that starts at the clock, for a view that may have had one before. */
  static seeded(clock: () => number = generationClock) {
    return new GenerationSource(Math.max(1, clock()), clock);
  }

  bump() {
    this.current = Math.max(this.current + 1, this.clock?.() ?? 0);
    return this.current;
  }
}

export function isCancelled(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "cancelled"
  );
}

function isAbort(error: unknown) {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : (error as { name?: unknown } | null)?.name === "AbortError";
}

export interface RenderQueueOptions<B extends Bitmap> {
  docId: string;
  /** Engine view whose generation counter these renders use. */
  view?: ViewName;
  generations: GenerationSource;
  cache: BitmapCache<B>;
  fetcher: Fetcher<B>;
  /** Requests kept outstanding at once; the engine is one thread, so few. */
  maxInFlight?: number;
  /**
   * Whether this queue may advance the generation to drop obsolete work. A
   * queue that shares its view's generation with another owner must not.
   */
  mayCancel?: boolean;
  /** Delay before asking again for a render the engine cancelled. */
  retryDelay?: number;
  onReady?: (job: RenderJob, entry: CacheEntry<B>) => void;
  onError?: (job: RenderJob, error: unknown) => void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

interface Flight {
  job: RenderJob;
  controller: AbortController;
  started: number;
}

/**
 * Turns "these renders are wanted now, most important first" into engine
 * requests: few at a time, obsolete ones aborted, cancelled ones retried
 * while still wanted, late results ignored.
 */
export class RenderQueue<B extends Bitmap> {
  private wanted: RenderJob[] = [];
  private wantedKeys = new Set<string>();
  private flights = new Map<string, Flight>();
  private failed = new Set<string>();
  private cooling = new Set<string>();
  private timer: unknown;
  private disposed = false;
  /** Exponential moving average of render cost, for the preview decision. */
  msPerMegapixel = 0;

  constructor(private options: RenderQueueOptions<B>) {}

  get inFlight() {
    return [...this.flights.keys()];
  }

  update(jobs: RenderJob[]) {
    if (this.disposed) return;
    this.wanted = jobs;
    this.wantedKeys = new Set(jobs.map((job) => job.key));
    let obsolete = false;
    for (const [key, flight] of this.flights) {
      if (!this.wantedKeys.has(key)) {
        flight.controller.abort();
        this.flights.delete(key);
        obsolete = true;
      }
    }
    if (obsolete && this.options.mayCancel !== false) {
      // The engine drops everything older than the new generation, including
      // renders that are still wanted, so send those again under it.
      this.options.generations.bump();
      for (const [key, flight] of this.flights) {
        flight.controller.abort();
        this.flights.delete(key);
      }
    }
    this.pump();
  }

  /** Forget failures, for example after the user asked to try again. */
  resetFailures() {
    this.failed.clear();
  }

  /** Accepts work again after dispose (React may unmount and remount). */
  resume() {
    this.disposed = false;
  }

  dispose() {
    this.disposed = true;
    for (const flight of this.flights.values()) flight.controller.abort();
    this.flights.clear();
    this.wanted = [];
    if (this.timer !== undefined) (this.options.clearTimer ?? clearTimeout)(this.timer as never);
  }

  private pump() {
    const max = this.options.maxInFlight ?? 2;
    for (const job of this.wanted) {
      if (this.flights.size >= max) return;
      if (
        this.flights.has(job.key) ||
        this.failed.has(job.key) ||
        this.cooling.has(job.key) ||
        this.options.cache.has(job.key)
      ) {
        continue;
      }
      this.start(job);
    }
  }

  private start(job: RenderJob) {
    const { cache, fetcher, generations, docId } = this.options;
    const now = this.options.now ?? (() => performance.now());
    const flight: Flight = { job, controller: new AbortController(), started: now() };
    this.flights.set(job.key, flight);
    const call: RenderCall = {
      docId,
      pageIndex: job.pageIndex,
      scale: job.scale,
      generation: generations.current,
      view: this.options.view,
      tile: job.tile,
      revision: job.revision,
    };
    fetcher(call, flight.controller.signal).then(
      (bitmap) => {
        if (this.flights.get(job.key) !== flight || flight.controller.signal.aborted) {
          // Late decode for something no longer wanted.
          bitmap.close();
          return;
        }
        this.flights.delete(job.key);
        if (job.kind !== "tile") this.record(bitmap, now() - flight.started);
        const entry = cache.set(job.key, job.group, bitmap, job.scale, job.revision ?? 0);
        this.options.onReady?.(job, entry);
        this.pump();
      },
      (error: unknown) => {
        if (this.flights.get(job.key) !== flight) return;
        this.flights.delete(job.key);
        if (flight.controller.signal.aborted || isAbort(error)) return;
        if (isCancelled(error)) {
          // Nothing here advanced the generation, so the engine has seen a
          // newer one (an earlier counter for this view). Catch up with it.
          if (call.generation === generations.current && this.options.mayCancel !== false) {
            generations.bump();
          }
          this.coolDown(job.key);
        } else {
          this.failed.add(job.key);
          this.options.onError?.(job, error);
        }
        this.pump();
      },
    );
  }

  private coolDown(key: string) {
    this.cooling.add(key);
    if (this.timer !== undefined) return;
    const setTimer = this.options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
    this.timer = setTimer(() => {
      this.timer = undefined;
      this.cooling.clear();
      if (!this.disposed) this.pump();
    }, this.options.retryDelay ?? 120);
  }

  private record(bitmap: Bitmap, elapsed: number) {
    const megapixels = (bitmap.width * bitmap.height) / 1e6;
    if (megapixels < 0.05) return;
    const sample = elapsed / megapixels;
    this.msPerMegapixel = this.msPerMegapixel
      ? this.msPerMegapixel * 0.7 + sample * 0.3
      : sample;
  }
}
