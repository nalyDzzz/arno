// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { PageDataSource } from "./pageData";
import { GenerationSource } from "./renderQueue";

interface Call {
  pageIndex: number;
  generation: number;
  resolve: (value: string) => void;
  reject: (error: unknown) => void;
}

function setup() {
  const calls: Call[] = [];
  const timers: (() => void)[] = [];
  const errors: number[] = [];
  const generations = new GenerationSource();
  const source = new PageDataSource<string>({
    generations,
    limit: 2,
    fetch: (pageIndex, generation) =>
      new Promise((resolve, reject) => calls.push({ pageIndex, generation, resolve, reject })),
    onError: (pageIndex) => errors.push(pageIndex),
    setTimer: (callback) => timers.push(callback),
  });
  return { calls, timers, errors, generations, source };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("page data", () => {
  test("fetches a mounted page once, with the view's generation, and caches it", async () => {
    const { calls, source } = setup();
    const release = source.want(3);
    source.want(3)();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ pageIndex: 3, generation: 1 });
    calls[0]!.resolve("text 3");
    await flush();
    expect(source.get(3)).toBe("text 3");
    release();
    source.want(3);
    expect(calls).toHaveLength(1);
  });

  test("a cancelled request is sent again under the new generation while mounted", async () => {
    const { calls, timers, generations, source } = setup();
    source.want(1);
    generations.bump();
    calls[0]!.reject({ code: "cancelled", message: "" });
    await flush();
    timers.shift()!();
    expect(calls[1]).toMatchObject({ pageIndex: 1, generation: 2 });
  });

  test("a cancelled request for a page that scrolled away is dropped", async () => {
    const { calls, timers, source } = setup();
    source.want(1)();
    calls[0]!.reject({ code: "cancelled", message: "" });
    await flush();
    expect(timers).toHaveLength(0);
  });

  test("other failures are reported once and not retried until reset", async () => {
    const { calls, errors, source } = setup();
    source.want(2)();
    calls[0]!.reject({ code: "brokenPage", message: "" });
    await flush();
    expect(errors).toEqual([2]);
    source.want(2);
    expect(calls).toHaveLength(1);
    source.resetFailures();
    source.want(2);
    expect(calls).toHaveLength(2);
  });

  test("keeps mounted pages and evicts the least recently used beyond the limit", async () => {
    const { calls, source } = setup();
    const releases = [0, 1, 2].map((page) => source.want(page));
    calls.forEach((call) => call.resolve(`p${call.pageIndex}`));
    await flush();
    expect([0, 1, 2].map((page) => source.has(page))).toEqual([true, true, true]);
    releases[0]!();
    source.want(3);
    calls[3]!.resolve("p3");
    await flush();
    expect(source.has(0)).toBe(false);
    expect(source.has(1) && source.has(2) && source.has(3)).toBe(true);
  });

  test("load resolves for pages that are not mounted", async () => {
    const { calls, source } = setup();
    const pending = source.load(5);
    calls[0]!.resolve("p5");
    await expect(pending).resolves.toBe("p5");
  });
});

describe("refreshing after an edit", () => {
  test("a mounted page loads again and keeps its old value until the new one arrives", async () => {
    const { calls, source } = setup();
    source.want(1);
    calls[0]!.resolve("old");
    await flush();
    source.refresh(1);
    expect(calls).toHaveLength(2);
    expect(source.get(1)).toBe("old");
    calls[1]!.resolve("new");
    await flush();
    expect(source.get(1)).toBe("new");
  });

  test("an unmounted page is dropped so the next mount asks again", async () => {
    const { calls, source } = setup();
    const release = source.want(2);
    calls[0]!.resolve("value");
    await flush();
    release();
    source.refresh(2);
    expect(source.has(2)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  test("a refresh during a load asks again once that load returns", async () => {
    const { calls, source } = setup();
    source.want(0);
    source.refresh(0);
    expect(calls).toHaveLength(1);
    calls[0]!.resolve("before edit");
    await flush();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve("after edit");
    await flush();
    expect(source.get(0)).toBe("after edit");
  });

  test("an equal refreshed value keeps the cached object", async () => {
    const calls: ((value: { text: string }) => void)[] = [];
    const source = new PageDataSource<{ text: string }>({
      generations: new GenerationSource(),
      fetch: () => new Promise((resolve) => calls.push(resolve)),
      equals: (a, b) => a.text === b.text,
    });
    source.want(0);
    const first = { text: "same" };
    calls[0]!(first);
    await flush();
    source.refresh(0);
    calls[1]!({ text: "same" });
    await flush();
    expect(source.get(0)).toBe(first);
  });
});
