// SPDX-License-Identifier: GPL-3.0-or-later
// Per-page data the overlays need (text runs, links), fetched only for
// mounted pages and cached per document. Requests carry the main view's
// generation, so the engine skips them once the view has scrolled on; a
// cancelled request is sent again while its page is still mounted.
import { isCancelled, type GenerationSource } from "./renderQueue";

export interface PageDataOptions<T> {
  generations: GenerationSource;
  fetch: (pageIndex: number, generation: number) => Promise<T>;
  /** A request failed for a reason other than cancellation. */
  onError?: (pageIndex: number, error: unknown) => void;
  /** Pages kept in the cache. */
  limit?: number;
  /** Delay before asking again when nothing advanced the generation yet. */
  retryDelay?: number;
  /** A refreshed value equal to the cached one keeps the cached object. */
  equals?: (a: T, b: T) => boolean;
  setTimer?: (callback: () => void, ms: number) => unknown;
}

export class PageDataSource<T> {
  private cache = new Map<number, T>();
  private inFlight = new Set<number>();
  private wanted = new Map<number, number>();
  private failed = new Set<number>();
  /** Pages whose in-flight request started before the last refresh. */
  private stale = new Set<number>();
  private listeners = new Set<() => void>();
  private disposed = false;

  constructor(private options: PageDataOptions<T>) {}

  get(pageIndex: number): T | undefined {
    return this.cache.get(pageIndex);
  }

  has(pageIndex: number) {
    return this.cache.has(pageIndex);
  }

  /** Marks a page as mounted and loads it if needed; returns the release. */
  want(pageIndex: number): () => void {
    this.wanted.set(pageIndex, (this.wanted.get(pageIndex) ?? 0) + 1);
    const cached = this.cache.get(pageIndex);
    if (cached !== undefined) {
      // Most recently used last.
      this.cache.delete(pageIndex);
      this.cache.set(pageIndex, cached);
    } else {
      this.request(pageIndex);
    }
    return () => {
      const count = (this.wanted.get(pageIndex) ?? 1) - 1;
      if (count > 0) this.wanted.set(pageIndex, count);
      else this.wanted.delete(pageIndex);
    };
  }

  /** Loads a page whether or not it is mounted (find, Select all). */
  load(pageIndex: number): Promise<T> {
    const cached = this.cache.get(pageIndex);
    if (cached !== undefined) return Promise.resolve(cached);
    const release = this.want(pageIndex);
    return new Promise<T>((resolve, reject) => {
      const check = () => {
        const value = this.cache.get(pageIndex);
        if (value !== undefined) {
          stop();
          release();
          resolve(value);
        } else if (this.failed.has(pageIndex) || this.disposed) {
          stop();
          release();
          reject(new Error("Page data unavailable"));
        }
      };
      const stop = this.subscribe(check);
      check();
    });
  }

  /** Forget failures so the next mount asks again. */
  resetFailures() {
    this.failed.clear();
  }

  /**
   * The page changed in the engine (an edit). A mounted page loads again and
   * keeps showing the old value until the new one arrives; an unmounted one
   * is dropped from the cache.
   */
  refresh(pageIndex: number) {
    if (this.disposed) return;
    this.failed.delete(pageIndex);
    if (!this.wanted.has(pageIndex)) {
      if (this.cache.delete(pageIndex)) this.notify();
      return;
    }
    if (this.inFlight.has(pageIndex)) {
      this.stale.add(pageIndex);
      return;
    }
    this.request(pageIndex, true);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  dispose() {
    this.disposed = true;
    this.cache.clear();
    this.wanted.clear();
    this.notify();
    this.listeners.clear();
  }

  private notify() {
    for (const listener of [...this.listeners]) listener();
  }

  private request(pageIndex: number, refreshing = false) {
    if (this.disposed || this.inFlight.has(pageIndex) || this.failed.has(pageIndex)) return;
    const { generations, fetch } = this.options;
    const generation = generations.current;
    this.inFlight.add(pageIndex);
    fetch(pageIndex, generation).then(
      (value) => {
        this.inFlight.delete(pageIndex);
        if (this.disposed) return;
        if (this.stale.delete(pageIndex)) {
          // An edit landed while this was loading: ask again.
          this.request(pageIndex, true);
          if (this.cache.has(pageIndex)) return;
        }
        const old = this.cache.get(pageIndex);
        if (refreshing && old !== undefined && this.options.equals?.(old, value)) return;
        this.cache.delete(pageIndex);
        this.cache.set(pageIndex, value);
        this.trim();
        this.notify();
      },
      (error: unknown) => {
        this.inFlight.delete(pageIndex);
        this.stale.delete(pageIndex);
        if (this.disposed) return;
        if (isCancelled(error)) {
          if (!this.wanted.has(pageIndex)) return;
          // Superseded by a newer generation: ask again under it. If nothing
          // advanced it here, the render queue will catch up shortly.
          const delay = generations.current === generation ? (this.options.retryDelay ?? 150) : 0;
          const setTimer = this.options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
          setTimer(() => {
            if (this.wanted.has(pageIndex) && (refreshing || !this.cache.has(pageIndex))) {
              this.request(pageIndex, refreshing);
            }
          }, delay);
          return;
        }
        this.failed.add(pageIndex);
        this.options.onError?.(pageIndex, error);
        this.notify();
      },
    );
  }

  private trim() {
    const limit = this.options.limit ?? 200;
    for (const key of this.cache.keys()) {
      if (this.cache.size <= limit) return;
      if (this.wanted.has(key)) continue;
      this.cache.delete(key);
    }
  }
}
