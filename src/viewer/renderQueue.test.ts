// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { BitmapCache } from "./bitmapCache";
import { GenerationSource, RenderQueue, type RenderCall, type RenderJob } from "./renderQueue";

interface Pending {
  call: RenderCall;
  signal: AbortSignal;
  resolve: (bitmap: FakeBitmap) => void;
  reject: (error: unknown) => void;
}

interface FakeBitmap {
  width: number;
  height: number;
  closed: boolean;
  close(): void;
}

function fakeBitmap(): FakeBitmap {
  const bitmap = { width: 10, height: 10, closed: false, close: () => (bitmap.closed = true) };
  return bitmap;
}

function setup(options: { mayCancel?: boolean; maxInFlight?: number } = {}) {
  const pending: Pending[] = [];
  const timers: (() => void)[] = [];
  const ready: string[] = [];
  const errors: string[] = [];
  const generations = new GenerationSource();
  const cache = new BitmapCache<FakeBitmap>(1e9);
  const queue = new RenderQueue<FakeBitmap>({
    docId: "7",
    generations,
    cache,
    maxInFlight: options.maxInFlight ?? 2,
    mayCancel: options.mayCancel,
    fetcher: (call, signal) =>
      new Promise((resolve, reject) => pending.push({ call, signal, resolve, reject })),
    onReady: (job) => ready.push(job.key),
    onError: (job) => errors.push(job.key),
    setTimer: (callback) => timers.push(callback),
    clearTimer: () => {},
    now: () => 0,
  });
  return { pending, timers, ready, errors, generations, cache, queue };
}

function job(page: number, scale = 1): RenderJob {
  return { key: `p${page}@${scale}`, group: `p${page}`, pageIndex: page, scale, kind: "page" };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("render queue", () => {
  test("keeps at most maxInFlight requests and goes in priority order", () => {
    const { pending, queue } = setup();
    queue.update([job(3), job(4), job(5)]);
    expect(pending.map((p) => p.call.pageIndex)).toEqual([3, 4]);
    expect(pending.every((p) => p.call.generation === 1 && p.call.docId === "7")).toBe(true);
  });

  test("caches results, reports them and starts the next job", async () => {
    const { pending, queue, cache, ready } = setup();
    queue.update([job(3), job(4), job(5)]);
    pending[0]!.resolve(fakeBitmap());
    await flush();
    expect(ready).toEqual(["p3@1"]);
    expect(cache.has("p3@1")).toBe(true);
    expect(pending.map((p) => p.call.pageIndex)).toEqual([3, 4, 5]);
  });

  test("pages leaving the viewport are aborted and the generation advances", async () => {
    const { pending, queue, generations } = setup();
    queue.update([job(1), job(2)]);
    queue.update([job(2), job(3)]);
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(generations.current).toBe(2);
    // Page 2 is still wanted, so it is asked for again under the new generation.
    expect(pending[1]!.signal.aborted).toBe(true);
    const live = pending.filter((p) => !p.signal.aborted);
    expect(live.map((p) => [p.call.pageIndex, p.call.generation])).toEqual([
      [2, 2],
      [3, 2],
    ]);
  });

  test("an unchanged wanted list does not cancel anything", () => {
    const { pending, queue, generations } = setup();
    queue.update([job(1), job(2)]);
    queue.update([job(1), job(2), job(3)]);
    expect(generations.current).toBe(1);
    expect(pending.some((p) => p.signal.aborted)).toBe(false);
  });

  test("late decodes for aborted requests are closed and ignored", async () => {
    const { pending, queue, ready, cache } = setup();
    queue.update([job(1)]);
    queue.update([]);
    const late = fakeBitmap();
    pending[0]!.resolve(late);
    await flush();
    expect(late.closed).toBe(true);
    expect(ready).toEqual([]);
    expect(cache.size).toBe(0);
  });

  test("cancelled renders are retried after a pause while still wanted", async () => {
    const { pending, queue, timers, errors } = setup();
    queue.update([job(1)]);
    pending[0]!.reject({ code: "cancelled", message: "Render superseded" });
    await flush();
    expect(errors).toEqual([]);
    expect(pending).toHaveLength(1);
    timers.shift()!();
    expect(pending).toHaveLength(2);
    expect(pending[1]!.call.pageIndex).toBe(1);
  });

  test("a cancel the queue did not cause catches the generation up with the engine", async () => {
    const { pending, queue, timers, generations } = setup();
    queue.update([job(1)]);
    // The engine already saw a newer generation for this view (an earlier
    // counter before a remount): the render comes back cancelled although
    // nothing here advanced the generation.
    pending[0]!.reject({ code: "cancelled", message: "View request superseded" });
    await flush();
    expect(generations.current).toBe(2);
    timers.shift()!();
    expect(pending[1]!.call).toMatchObject({ pageIndex: 1, generation: 2 });
  });

  test("a cancel caused by the queue's own bump does not bump again", async () => {
    const { pending, queue, generations } = setup();
    queue.update([job(1), job(2)]);
    queue.update([job(2)]);
    expect(generations.current).toBe(2);
    // The aborted generation-1 request for page 2 settles late as cancelled.
    pending[1]!.reject({ code: "cancelled", message: "View request superseded" });
    await flush();
    expect(generations.current).toBe(2);
  });

  test("renders carry the queue's engine view", () => {
    const pending: RenderCall[] = [];
    const queue = new RenderQueue<FakeBitmap>({
      docId: "7",
      view: "thumbs",
      generations: new GenerationSource(),
      cache: new BitmapCache<FakeBitmap>(1e9),
      fetcher: (call) => {
        pending.push(call);
        return new Promise(() => {});
      },
    });
    queue.update([job(1)]);
    expect(pending[0]).toMatchObject({ view: "thumbs", generation: 1 });
  });

  test("other errors are reported once and not retried", async () => {
    const { pending, queue, timers, errors } = setup();
    queue.update([job(1)]);
    pending[0]!.reject({ code: "internal", message: "boom" });
    await flush();
    expect(errors).toEqual(["p1@1"]);
    queue.update([job(1)]);
    expect(timers).toHaveLength(0);
    expect(pending).toHaveLength(1);
    queue.resetFailures();
    queue.update([job(1)]);
    expect(pending).toHaveLength(2);
  });

  test("a queue that may not cancel never advances the shared generation", () => {
    const { pending, queue, generations } = setup({ mayCancel: false });
    queue.update([job(1), job(2)]);
    queue.update([job(5)]);
    expect(generations.current).toBe(1);
    expect(pending[0]!.signal.aborted && pending[1]!.signal.aborted).toBe(true);
    expect(pending[2]!.call).toMatchObject({ pageIndex: 5, generation: 1 });
  });

  test("cached jobs are skipped", () => {
    const { pending, queue, cache } = setup();
    cache.set("p1@1", "p1", fakeBitmap(), 1);
    queue.update([job(1), job(2)]);
    expect(pending.map((p) => p.call.pageIndex)).toEqual([2]);
  });

  test("dispose aborts everything", () => {
    const { pending, queue } = setup();
    queue.update([job(1), job(2)]);
    queue.dispose();
    expect(pending.every((p) => p.signal.aborted)).toBe(true);
    queue.update([job(3)]);
    expect(pending).toHaveLength(2);
  });

  test("resume after dispose accepts work again (React remounts)", () => {
    const { pending, queue } = setup();
    queue.update([job(1)]);
    queue.dispose();
    queue.resume();
    queue.update([job(1), job(2)]);
    expect(pending.slice(1).map((p) => p.call.pageIndex)).toEqual([1, 2]);
    expect(pending[0]!.signal.aborted).toBe(true);
  });
});
