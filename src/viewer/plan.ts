// SPDX-License-Identifier: GPL-3.0-or-later
// Decides which renders a view wants right now, most important first.
import { deviceSize, isQuarterTurn, type Layout, type PageSize, type Rotation } from "./layout";
import type { RenderJob } from "./renderQueue";
import {
  TILE_SIZE,
  boxToSurface,
  cappedScale,
  intersect,
  needsTiles,
  planTiles,
  type Rect,
  type TilePlan,
} from "./tiles";

/** Whole-page backdrop under tiles: cheap, blurry, always complete. */
export const BASE_MAX_PIXELS = 2 * 1024 * 1024;
/** Render cost assumed before the first measurement (WebView2 benchmark). */
export const DEFAULT_MS_PER_MEGAPIXEL = 15;
/** Show a quick low-resolution pass first when the sharp one takes longer. */
export const PREVIEW_THRESHOLD_MS = 50;
/** Scales above 0.35 are interactive in the engine; previews must be too. */
export const PREVIEW_MIN_SCALE = 0.36;
/** Tiles kept beyond the visible edges, in device pixels. */
export const TILE_MARGIN = 256;

export function scaleKey(scale: number) {
  return scale.toFixed(4);
}

export function pageGroup(prefix: string, pageIndex: number) {
  return `${prefix}/${pageIndex}`;
}

export function tileGroup(prefix: string, pageIndex: number) {
  return `${prefix}/${pageIndex}/tiles`;
}

/** Revision 0 (an unedited page) adds nothing, so keys stay as before. */
function revisionKey(revision: number) {
  return revision > 0 ? `~r${revision}` : "";
}

export function pageKey(prefix: string, pageIndex: number, scale: number, revision = 0) {
  return `${prefix}/${pageIndex}@${scaleKey(scale)}${revisionKey(revision)}`;
}

export function tileKey(prefix: string, pageIndex: number, scale: number, tile: string, revision = 0) {
  return `${prefix}/${pageIndex}@${scaleKey(scale)}${revisionKey(revision)}#${tile}`;
}

export interface PagePlan {
  pageIndex: number;
  /** Device pixels per point the page should be sharp at. */
  scale: number;
  /** Size of the unrotated page surface at `scale`, in device pixels. */
  device: { width: number; height: number };
  tiled: boolean;
  /** Scale of the whole-page bitmap: `scale`, or the backdrop scale when tiled. */
  baseScale: number;
  /** Wanted tiles (tiled pages only). */
  tiles: TilePlan[];
}

export interface MainPlanInput {
  prefix: string;
  layout: Layout;
  pages: readonly PageSize[];
  /** Pages to keep rendered: the visible ones plus overscan. */
  range: [number, number];
  /** The visible part of the content, in content coordinates. */
  viewport: Rect;
  /** False while a zoom gesture is still going: draw stretched, request nothing. */
  settled: boolean;
  /** Whether anything at all is cached for a page (any scale, any view). */
  hasAny: (pageIndex: number) => boolean;
  /** Pages the engine cannot load; they show a placeholder and are never requested. */
  isBroken?: (pageIndex: number) => boolean;
  /** Current revision of a page after edits (0 when unedited). */
  revisionOf?: (pageIndex: number) => number;
  msPerMegapixel: number;
}

/** Part of a page box that is visible, mapped to device pixels of the surface. */
export function visibleSurfaceRect(layout: Layout, pageIndex: number, viewport: Rect) {
  const box: Rect = {
    x: layout.lefts[pageIndex]!,
    y: layout.tops[pageIndex]!,
    width: layout.widths[pageIndex]!,
    height: layout.heights[pageIndex]!,
  };
  const visible = intersect(box, viewport);
  if (!visible) return null;
  const local: Rect = {
    x: visible.x - box.x,
    y: visible.y - box.y,
    width: visible.width,
    height: visible.height,
  };
  const swap = isQuarterTurn(layout.rotation);
  const surfaceWidth = swap ? box.height : box.width;
  const surfaceHeight = swap ? box.width : box.height;
  const surface = boxToSurface(local, layout.rotation, surfaceWidth, surfaceHeight);
  const dpr = layout.dpr;
  return {
    x: surface.x * dpr,
    y: surface.y * dpr,
    width: surface.width * dpr,
    height: surface.height * dpr,
  };
}

export function planPage(
  layout: Layout,
  page: PageSize,
  pageIndex: number,
  viewport: Rect | null,
): PagePlan {
  const scale = layout.scale;
  const device = deviceSize(page, scale);
  const tiled = needsTiles(device.width, device.height);
  if (!tiled) return { pageIndex, scale, device, tiled, baseScale: scale, tiles: [] };
  const visible = viewport && visibleSurfaceRect(layout, pageIndex, viewport);
  return {
    pageIndex,
    scale,
    device,
    tiled,
    baseScale: cappedScale(page.width, page.height, scale, BASE_MAX_PIXELS),
    tiles: visible ? planTiles(device.width, device.height, visible, TILE_SIZE, TILE_MARGIN) : [],
  };
}

function distanceOrder(layout: Layout, range: [number, number], center: number) {
  const order: number[] = [];
  for (let i = range[0]; i <= range[1]; i++) order.push(i);
  const mid = (i: number) => layout.tops[i]! + layout.heights[i]! / 2;
  return order.sort((a, b) => Math.abs(mid(a) - center) - Math.abs(mid(b) - center));
}

export function planMain(input: MainPlanInput): { plans: PagePlan[]; jobs: RenderJob[] } {
  const { prefix, layout, pages, viewport } = input;
  // A range measured before the page list shrank may run past its end.
  const range: [number, number] = [input.range[0], Math.min(input.range[1], pages.length - 1, layout.tops.length - 1)];
  const plans: PagePlan[] = [];
  const jobs: RenderJob[] = [];
  if (range[1] < range[0]) return { plans, jobs };
  const order = distanceOrder(layout, range, viewport.y + viewport.height / 2);
  const visible = new Set<number>();
  for (const index of order) {
    const plan = planPage(layout, pages[index]!, index, viewport);
    plans.push(plan);
    const top = layout.tops[index]!;
    if (top < viewport.y + viewport.height && top + layout.heights[index]! > viewport.y) {
      visible.add(index);
    }
  }
  if (!input.settled) return { plans, jobs };
  const wanted = input.isBroken ? plans.filter((plan) => !input.isBroken!(plan.pageIndex)) : plans;

  const cost = input.msPerMegapixel || DEFAULT_MS_PER_MEGAPIXEL;
  const revisionOf = input.revisionOf ?? (() => 0);
  const wholePage = (plan: PagePlan, scale: number, kind: RenderJob["kind"]): RenderJob => {
    const revision = revisionOf(plan.pageIndex);
    return {
      key: pageKey(prefix, plan.pageIndex, scale, revision),
      group: pageGroup(prefix, plan.pageIndex),
      pageIndex: plan.pageIndex,
      scale,
      kind,
      ...(revision ? { revision } : {}),
    };
  };

  // 1. Quick previews for visible pages that show nothing yet.
  for (const plan of wanted) {
    if (!visible.has(plan.pageIndex) || input.hasAny(plan.pageIndex)) continue;
    const megapixels = plan.tiled
      ? Math.min(plan.tiles.length, 4) + BASE_MAX_PIXELS / 1e6
      : (plan.device.width * plan.device.height) / 1e6;
    const preview = Math.max(PREVIEW_MIN_SCALE, plan.baseScale / 4);
    if (megapixels * cost > PREVIEW_THRESHOLD_MS && preview < plan.baseScale / 1.5) {
      jobs.push(wholePage(plan, preview, "preview"));
    }
  }
  // 2. Sharp renders of visible pages: whole pages or visible tiles.
  for (const plan of wanted) {
    if (!visible.has(plan.pageIndex)) continue;
    if (!plan.tiled) {
      jobs.push(wholePage(plan, plan.scale, "page"));
      continue;
    }
    const revision = revisionOf(plan.pageIndex);
    for (const tile of plan.tiles) {
      jobs.push({
        key: tileKey(prefix, plan.pageIndex, plan.scale, tile.key, revision),
        group: tileGroup(prefix, plan.pageIndex),
        pageIndex: plan.pageIndex,
        scale: plan.scale,
        tile: { x: tile.x, y: tile.y, width: tile.width, height: tile.height },
        kind: "tile",
        ...(revision ? { revision } : {}),
      });
    }
  }
  // 3. Backdrops of visible tiled pages, then everything in the overscan.
  for (const plan of wanted) {
    if (visible.has(plan.pageIndex) && plan.tiled) jobs.push(wholePage(plan, plan.baseScale, "page"));
  }
  for (const plan of wanted) {
    if (!visible.has(plan.pageIndex)) jobs.push(wholePage(plan, plan.baseScale, "page"));
  }
  return { plans, jobs };
}

/** Device pixels per point for a thumbnail box `boxWidth` CSS pixels wide. */
export function thumbnailScale(page: PageSize, rotation: Rotation, boxWidth: number, dpr: number) {
  const width = isQuarterTurn(rotation) ? page.height : page.width;
  return (boxWidth * dpr) / width;
}

export function planThumbnails(
  prefix: string,
  pages: readonly PageSize[],
  rotation: Rotation,
  range: [number, number],
  boxWidth: number,
  dpr: number,
  focus: number,
  isBroken?: (pageIndex: number) => boolean,
  revisionOf: (pageIndex: number) => number = () => 0,
): RenderJob[] {
  const jobs: RenderJob[] = [];
  // A range measured before the page list shrank may run past its end.
  const last = Math.min(range[1], pages.length - 1);
  for (let i = range[0]; i <= last; i++) {
    if (isBroken?.(i)) continue;
    const scale = thumbnailScale(pages[i]!, rotation, boxWidth, dpr);
    const revision = revisionOf(i);
    jobs.push({
      key: pageKey(prefix, i, scale, revision),
      group: pageGroup(prefix, i),
      pageIndex: i,
      scale,
      kind: "page",
      ...(revision ? { revision } : {}),
    });
  }
  return jobs.sort((a, b) => Math.abs(a.pageIndex - focus) - Math.abs(b.pageIndex - focus));
}
