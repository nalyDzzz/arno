// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { fitScale, hasTransparency, inkBounds, inkCoverage, padBounds, paperLevels, removeBackground } from "./pixels";

/** An image filled with one color, with optional pixels set. */
function image(width: number, height: number, fill: [number, number, number, number], set: [number, number, [number, number, number, number]][] = []) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(fill, i);
  for (const [x, y, color] of set) data.set(color, (y * width + x) * 4);
  return data;
}

describe("signature pixels", () => {
  it("makes paper transparent and keeps ink opaque, with soft edges", () => {
    const data = new Uint8ClampedArray([
      250, 250, 245, 255, // paper
      20, 30, 120, 255, // blue ink
      190, 190, 190, 255, // edge: inside the ramp
      255, 255, 255, 0, // already transparent
    ]);
    removeBackground(data, 220, 60);
    expect(data[3]).toBe(0);
    expect(data[7]).toBe(255);
    expect(data[11]).toBeGreaterThan(0);
    expect(data[11]).toBeLessThan(255);
    expect(data[15]).toBe(0);
    // Colors are left alone: only alpha changes.
    expect([...data.slice(4, 7)]).toEqual([20, 30, 120]);
    expect(hasTransparency(data)).toBe(true);
  });

  it("keeps everything at the highest threshold except pure white", () => {
    const data = new Uint8ClampedArray([255, 255, 255, 255, 240, 240, 240, 255]);
    removeBackground(data, 255, 1);
    expect(data[3]).toBe(0);
    expect(data[7]).toBe(255);
  });

  it("measures ink against the paper around it, so shading in a photo goes too", () => {
    // Paper that darkens from 240 to 200 left to right, a dark stroke across
    // the middle, and a short pencil mark near the darker edge.
    const width = 200;
    const height = 60;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const paper = Math.round(240 - (40 * x) / (width - 1));
        const stroke = y >= 26 && y < 34 && x >= 20 && x <= 180;
        const pencil = x === 190 && y >= 10 && y <= 20;
        const value = stroke ? 30 : pencil ? paper - 70 : paper;
        data.set([value, value, value, 255], (y * width + x) * 4);
      }
    }
    // Against pure white, the darker paper stays partly opaque: the trim
    // would take in the whole height.
    const plain = removeBackground(data.slice(), 207, 48);
    expect(inkBounds(plain, width, height)!.height).toBe(height);

    const levels = paperLevels(data, width, height, 16);
    expect(levels[0]).toBeGreaterThan(235);
    expect(levels[width - 1]).toBeLessThan(levels[0]! - 25);
    removeBackground(data, 207, 48, levels);
    expect(inkBounds(data, width, height)).toEqual({ x: 20, y: 10, width: 171, height: 24 });
    expect(data[(30 * width + 100) * 4 + 3]).toBe(255);
    expect(data[(15 * width + 190) * 4 + 3]).toBeGreaterThan(150);
  });

  it("finds the ink's bounds to trim to, and pads them inside the image", () => {
    const data = image(10, 6, [0, 0, 0, 0], [
      [2, 1, [0, 0, 0, 255]],
      [7, 4, [0, 0, 0, 200]],
      [9, 5, [0, 0, 0, 3]], // too faint to count
    ]);
    const bounds = inkBounds(data, 10, 6);
    expect(bounds).toEqual({ x: 2, y: 1, width: 6, height: 4 });
    expect(padBounds(bounds!, 3, 10, 6)).toEqual({ x: 0, y: 0, width: 10, height: 6 });
    expect(inkBounds(image(4, 4, [255, 255, 255, 0]), 4, 4)).toBeNull();
  });

  it("measures how much of the image is ink", () => {
    const data = image(2, 2, [0, 0, 0, 0], [[0, 0, [0, 0, 0, 255]]]);
    expect(inkCoverage(data)).toBe(0.25);
    expect(hasTransparency(image(2, 1, [0, 0, 0, 255]))).toBe(false);
  });

  it("scales big images down within the side and pixel limits, never up", () => {
    expect(fitScale(1000, 300)).toBe(1);
    expect(fitScale(4800, 600)).toBe(0.5);
    const scale = fitScale(2000, 2000);
    expect(2000 * scale * 2000 * scale).toBeLessThanOrEqual(1_500_000 + 1);
    expect(fitScale(0, 10)).toBe(1);
  });
});
