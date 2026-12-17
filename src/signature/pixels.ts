// SPDX-License-Identifier: GPL-3.0-or-later
// Pixel work for signatures, without a canvas: removing a photo's paper
// background by brightness, finding the ink's bounds to trim to, and sizing
// within the engine's limits. Data is RGBA, 8 bits per channel, row-major.

export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Perceived brightness, 0–255 (Rec. 709 weights). */
export function luminance(r: number, g: number, b: number) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Paper darker than this is treated as this bright (a very dark photo). */
const DARKEST_PAPER = 96;

/**
 * How bright the paper is around each pixel, so uneven light in a photo (a
 * shadow, a vignette) isn't taken for ink: the 90th percentile of brightness
 * in each cell of a grid, raised to the brightest of its neighbors (a cell
 * that is mostly ink), then interpolated between cell centers.
 */
export function paperLevels(data: Uint8ClampedArray, width: number, height: number, cell = 32): Float32Array {
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cell));
  const grid = new Float32Array(cols * rows);
  const histogram = new Uint32Array(256);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      histogram.fill(0);
      let count = 0;
      for (let y = row * cell; y < Math.min(height, (row + 1) * cell); y++) {
        for (let x = col * cell; x < Math.min(width, (col + 1) * cell); x++) {
          const i = (y * width + x) * 4;
          if (data[i + 3]! < 128) continue;
          histogram[Math.round(luminance(data[i]!, data[i + 1]!, data[i + 2]!))]!++;
          count++;
        }
      }
      let level = 255;
      if (count) {
        let seen = 0;
        for (level = 0; level < 255; level++) {
          seen += histogram[level]!;
          if (seen >= count * 0.9) break;
        }
      }
      grid[row * cols + col] = level;
    }
  }
  const raised = new Float32Array(grid.length);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      let level = 0;
      for (let r = Math.max(0, row - 1); r <= Math.min(rows - 1, row + 1); r++) {
        for (let c = Math.max(0, col - 1); c <= Math.min(cols - 1, col + 1); c++) {
          level = Math.max(level, grid[r * cols + c]!);
        }
      }
      raised[row * cols + col] = Math.max(DARKEST_PAPER, level);
    }
  }
  // Each pixel's position between cell centers: the lower cell and the weight of the next.
  const between = (position: number, count: number): [number, number] => {
    const g = Math.max(0, Math.min(count - 1, (position + 0.5) / cell - 0.5));
    const low = Math.floor(g);
    return [low, g - low];
  };
  const columns = Array.from({ length: width }, (_, x) => between(x, cols));
  const levels = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const [r0, fy] = between(y, rows);
    const r1 = Math.min(rows - 1, r0 + 1);
    for (let x = 0; x < width; x++) {
      const [c0, fx] = columns[x]!;
      const c1 = Math.min(cols - 1, c0 + 1);
      const top = raised[r0 * cols + c0]! * (1 - fx) + raised[r0 * cols + c1]! * fx;
      const bottom = raised[r1 * cols + c0]! * (1 - fx) + raised[r1 * cols + c1]! * fx;
      levels[y * width + x] = top * (1 - fy) + bottom * fy;
    }
  }
  return levels;
}

/**
 * Makes paper transparent: pixels at or above `threshold` brightness get no
 * alpha; ink `softness` levels darker than that stays fully opaque, with a
 * ramp between so stroke edges stay smooth. With `levels` (paperLevels),
 * brightness is measured against the paper around each pixel rather than
 * pure white. Colors and existing transparency are kept. Works in place and
 * returns the data.
 */
export function removeBackground(
  data: Uint8ClampedArray,
  threshold: number,
  softness = 48,
  levels?: Float32Array,
): Uint8ClampedArray {
  const top = Math.max(1, Math.min(255, threshold));
  const bottom = Math.max(0, top - Math.max(1, softness));
  for (let i = 0; i < data.length; i += 4) {
    let light = luminance(data[i]!, data[i + 1]!, data[i + 2]!);
    if (levels) light = Math.min(255, (light * 255) / levels[i / 4]!);
    let keep: number;
    if (light >= top) keep = 0;
    else if (light <= bottom) keep = 1;
    else keep = (top - light) / (top - bottom);
    data[i + 3] = Math.round(data[i + 3]! * keep);
  }
  return data;
}

/** The smallest box holding every pixel with more than `minAlpha`; null if none does. */
export function inkBounds(data: Uint8ClampedArray, width: number, height: number, minAlpha = 8): Bounds | null {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[row + x * 4 + 3]! <= minAlpha) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < 0) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** A box grown by `margin` on each side, kept inside the image. */
export function padBounds(bounds: Bounds, margin: number, width: number, height: number): Bounds {
  const x = Math.max(0, bounds.x - margin);
  const y = Math.max(0, bounds.y - margin);
  return {
    x,
    y,
    width: Math.min(width, bounds.x + bounds.width + margin) - x,
    height: Math.min(height, bounds.y + bounds.height + margin) - y,
  };
}

/** The engine takes stamp images up to 4,194,304 pixels; Recto keeps signatures well under. */
export const MAX_SIGNATURE_PIXELS = 1_500_000;
export const MAX_SIGNATURE_SIDE = 2400;

/** Scale (≤ 1) that fits a size within the signature limits, keeping proportions. */
export function fitScale(width: number, height: number, maxSide = MAX_SIGNATURE_SIDE, maxPixels = MAX_SIGNATURE_PIXELS) {
  if (width <= 0 || height <= 0) return 1;
  const bySide = maxSide / Math.max(width, height);
  const byArea = Math.sqrt(maxPixels / (width * height));
  return Math.min(1, bySide, byArea);
}

/** True when some pixel is see-through: a signature should never be a solid box. */
export function hasTransparency(data: Uint8ClampedArray) {
  for (let i = 3; i < data.length; i += 4) if (data[i]! < 255) return true;
  return false;
}

/** Share of pixels that keep any ink (to warn when a photo's paper stayed). */
export function inkCoverage(data: Uint8ClampedArray, minAlpha = 8) {
  const total = data.length / 4;
  if (total === 0) return 0;
  let inked = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i]! > minAlpha) inked++;
  return inked / total;
}
