// SPDX-License-Identifier: GPL-3.0-or-later
// Moves cached page bitmaps to their page's new index after the page list
// changed, so reordered pages show at once instead of rendering again, and
// no index ever shows another page's old bitmap as a fallback.
import type { PageListChange } from "../document/pageList";
import type { BitmapCache, Bitmap, CacheEntry, Rekey } from "./bitmapCache";
import { pageGroup, pageKey, tileGroup, tileKey } from "./plan";

export interface RevisionMaps {
  /** Revision of each old index before the change. */
  before: (oldIndex: number) => number;
  /** Revision of each new index after the change. */
  after: (newIndex: number) => number;
}

/** Index and kind of a cache group of `prefix` ("doc/main"), or null for other groups. */
export function parseGroup(prefix: string, group: string): { index: number; tiles: boolean } | null {
  if (!group.startsWith(`${prefix}/`)) return null;
  const rest = group.slice(prefix.length + 1);
  const match = /^(\d+)(\/tiles)?$/.exec(rest);
  if (!match) return null;
  return { index: Number(match[1]), tiles: Boolean(match[2]) };
}

/**
 * Where one cached bitmap goes. A page that kept its content keeps its
 * bitmap, now at the current revision of its new index. A page that turned
 * keeps a whole-page bitmap as a stale fallback that is drawn turned; its
 * tiles go. A removed page, or one that changed in an unknown way, loses
 * its bitmaps.
 */
export function rekeyEntry(
  prefix: string,
  entry: Pick<CacheEntry<Bitmap>, "key" | "group" | "scale" | "revision" | "turn">,
  change: PageListChange,
  revisions: RevisionMaps,
): Rekey {
  const parsed = parseGroup(prefix, entry.group);
  if (!parsed) return null;
  const target = change.toNew[parsed.index];
  if (target === undefined || target < 0) return null;
  const id = change.after[target]!.id;
  const current = revisions.after(target);
  const stale = Math.max(0, current - 1);
  let revision = entry.revision === revisions.before(parsed.index) ? current : stale;
  let turn = entry.turn ?? 0;
  if (change.changed.has(id)) {
    const degrees = change.changed.get(id);
    if (parsed.tiles || degrees === undefined) return null;
    revision = stale;
    turn = (((turn + degrees) % 360) + 360) % 360;
  }
  if (parsed.tiles) {
    const tile = entry.key.slice(entry.key.indexOf("#") + 1);
    return {
      key: tileKey(prefix, target, entry.scale, tile, revision),
      group: tileGroup(prefix, target),
      revision,
    };
  }
  return {
    key: pageKey(prefix, target, entry.scale, revision),
    group: pageGroup(prefix, target),
    revision,
    ...(turn ? { turn } : {}),
  };
}

/** Re-keys every bitmap of one document view after a page list change. */
export function remapBitmaps<B extends Bitmap>(
  cache: BitmapCache<B>,
  prefix: string,
  change: PageListChange,
  revisions: RevisionMaps,
) {
  cache.rekey(
    (entry) => entry.group.startsWith(`${prefix}/`),
    (entry) => rekeyEntry(prefix, entry, change, revisions),
  );
}
