// SPDX-License-Identifier: GPL-3.0-or-later
// Foundation review finding 4: the engine accepts a view's generation only
// at or above the highest it has seen, and never resets it while the
// document is open. A UI counter that restarts lower after a remount would
// see every render cancelled.
import { describe, expect, test, vi } from "vitest";
import { GenerationSource } from "./renderQueue";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol: string) => `http://${protocol}.localhost/${path}`,
  invoke: () => Promise.reject(new Error("no engine in tests")),
  Channel: class {},
}));

/** The engine's rule from src-tauri/src/engine/scheduler.rs (Generations::submit). */
class EngineView {
  highest = 0;
  submit(generation: number) {
    if (generation < this.highest) return "cancelled";
    this.highest = generation;
    return "ok";
  }
}

describe("generation counters", () => {
  test("bumps never go below the clock or the previous value", () => {
    let now = 1000;
    const source = GenerationSource.seeded(() => now);
    expect(source.current).toBe(1000);
    expect(source.bump()).toBe(1001);
    expect(source.bump()).toBe(1002);
    now = 5000;
    expect(source.bump()).toBe(5000);
    now = 10;
    expect(source.bump()).toBe(5001);
  });

  test("a counter recreated after a remount starts above what the engine saw", () => {
    let now = 1_000_000;
    const engine = new EngineView();
    const first = GenerationSource.seeded(() => now);
    for (let i = 0; i < 50; i++) {
      // Fifty scroll steps within the same microsecond: the worst case.
      expect(engine.submit(first.bump())).toBe("ok");
    }
    now += 1000;
    const second = GenerationSource.seeded(() => now);
    expect(second.current).toBeGreaterThan(engine.highest);
    expect(engine.submit(second.current)).toBe("ok");
  });

  test("an unseeded counter (the old behavior) would be refused after a remount", () => {
    const engine = new EngineView();
    const first = new GenerationSource();
    for (let i = 0; i < 5; i++) engine.submit(first.bump());
    expect(engine.submit(new GenerationSource().current)).toBe("cancelled");
  });

  test("viewers share one counter per document view across remounts and tab switches", async () => {
    const { forgetDocument, generationFor } = await import("./engine");
    const main = generationFor("41", "main");
    main.bump();
    const value = main.current;
    // A remounted viewer (or the same tab shown again) asks for its counter again.
    expect(generationFor("41", "main")).toBe(main);
    expect(generationFor("41", "main").current).toBe(value);
    // Thumbnails have their own engine view and their own counter.
    expect(generationFor("41", "thumbs")).not.toBe(main);
    // Closing the document drops its counters; the engine drops its own too.
    forgetDocument("41");
    expect(generationFor("41", "main")).not.toBe(main);
  });
});
