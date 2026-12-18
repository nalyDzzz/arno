// SPDX-License-Identifier: GPL-3.0-or-later
// Hit testing in page points for the native text selection overlay.
import type { TextRun } from "../lib/api/types";
import type { Rotation } from "./layout";

export interface RunHit {
  run: number;
  /** Character offset in the run's text (0..text.length). */
  offset: number;
}

/** Converts a point in the rotated page box (CSS px) back to page points. */
export function boxToPage(
  bx: number,
  by: number,
  rotation: Rotation,
  surfaceWidth: number,
  surfaceHeight: number,
  scale: number,
) {
  let x: number;
  let y: number;
  switch (rotation) {
    case 0:
      x = bx;
      y = by;
      break;
    case 90:
      x = by;
      y = surfaceHeight - bx;
      break;
    case 180:
      x = surfaceWidth - bx;
      y = surfaceHeight - by;
      break;
    case 270:
      x = surfaceWidth - by;
      y = bx;
      break;
  }
  return { x: x / scale, y: y / scale };
}

/** The point in the run's own frame: u along the baseline, v down from its top. */
function local(run: TextRun, x: number, y: number) {
  const radians = (run.angle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = x - run.x;
  const dy = y - run.y;
  return { u: dx * cos + dy * sin, v: -dx * sin + dy * cos };
}

/**
 * The run and character nearest to (x, y), in points. A point beside a line
 * (inside its band) always picks that line, before or after its text, as
 * text editors do; otherwise the closest run wins.
 */
export function nearestRun(runs: readonly TextRun[], x: number, y: number): RunHit | null {
  let best: { index: number; band: boolean; distance: number; u: number } | null = null;
  runs.forEach((run, index) => {
    if (!run.text.trim()) return;
    const { u, v } = local(run, x, y);
    const band = v >= 0 && v <= run.height;
    const du = u < 0 ? -u : u > run.width ? u - run.width : 0;
    const dv = v < 0 ? -v : v > run.height ? v - run.height : 0;
    const distance = band ? du : Math.hypot(du, dv);
    const better =
      !best ||
      (band && !best.band) ||
      (band === best.band && distance < best.distance - 1e-9);
    if (better) best = { index, band, distance, u };
  });
  if (!best) return null;
  const { index, u } = best as { index: number; u: number };
  const run = runs[index]!;
  // PDFium supplies one center per non-space Unicode scalar. DOM offsets
  // count UTF-16 units. A synthetic separator has no box, so divide
  // its gap halfway between the adjacent centers. Neither side includes
  // the next letter and the final range trims the separator.
  if (run.glyphCenters) {
    let glyph = 0;
    let units = 0;
    let offset = 0;
    for (const ch of run.text) {
      units += ch.length;
      if (!ch.trim()) continue;
      const center = run.glyphCenters[glyph]!;
      if (center > u) {
        const previous = run.glyphCenters[glyph - 1];
        if (previous !== undefined && u > (previous + center) / 2) offset = units - ch.length;
        break;
      }
      glyph++;
      offset = units;
    }
    return { run: index, offset };
  }
  // OCR exposes only a word box.
  const visible = run.text.trimEnd().length;
  let offset: number;
  if (u <= 0) offset = 0;
  else if (u >= run.width) offset = run.eol ? run.text.length : visible;
  else offset = Math.min(visible, Math.round((u / run.width) * visible));
  return { run: index, offset };
}
