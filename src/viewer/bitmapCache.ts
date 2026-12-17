// SPDX-License-Identifier: GPL-3.0-or-later

/** What the cache needs from an ImageBitmap; tests pass plain objects. */
export interface Bitmap {
  readonly width: number;
  readonly height: number;
  close(): void;
}

export interface CacheEntry<B extends Bitmap = Bitmap> {
  key: string;
  /** Groups entries for lookups such as "any render of page 3 of this view". */
  group: string;
  bitmap: B;
  /** Device pixels per point the bitmap was rendered at. */
  scale: number;
  /** Page revision the bitmap shows (ARCHITECTURE "Editing and saving"). */
  revision: number;
  /**
   * Clockwise degrees to turn the bitmap by when drawing it: a page rotated
   * in Organize keeps showing its old bitmap, turned, until it renders again.
   */
  turn?: number;
  bytes: number;
}

/** Where an entry goes when its page moves; null drops (and closes) it. */
export type Rekey = { key: string; group: string; revision: number; turn?: number } | null;

/**
 * Least-recently-used bitmap cache with a byte budget. Evicted bitmaps are
 * closed so their memory is released right away instead of at GC.
 */
export class BitmapCache<B extends Bitmap = Bitmap> {
  private entries = new Map<string, CacheEntry<B>>();
  private groups = new Map<string, Set<string>>();
  private used = 0;

  constructor(private budget: number) {}

  get bytes() {
    return this.used;
  }

  get size() {
    return this.entries.size;
  }

  /** Returns the entry and marks it as most recently used. */
  get(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  has(key: string) {
    return this.entries.has(key);
  }

  set(key: string, group: string, bitmap: B, scale: number, revision = 0) {
    this.delete(key);
    const entry: CacheEntry<B> = {
      key,
      group,
      bitmap,
      scale,
      revision,
      bytes: bitmap.width * bitmap.height * 4,
    };
    this.entries.set(key, entry);
    let members = this.groups.get(group);
    if (!members) this.groups.set(group, (members = new Set()));
    members.add(key);
    this.used += entry.bytes;
    this.evict(key);
    return entry;
  }

  delete(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.used -= entry.bytes;
    const members = this.groups.get(entry.group);
    members?.delete(key);
    if (members?.size === 0) this.groups.delete(entry.group);
    entry.bitmap.close();
    return true;
  }

  /** Entries of one group, without touching their recency. */
  inGroup(group: string): CacheEntry<B>[] {
    const keys = this.groups.get(group);
    if (!keys) return [];
    return [...keys].map((key) => this.entries.get(key)!);
  }

  /**
   * The most useful bitmap of a group for drawing at `scale`: the exact scale
   * if cached, else the sharpest one, else nothing. With a revision, bitmaps
   * of that revision come first; without any, the newest older revision is
   * returned so an edited page keeps showing something until it re-renders.
   */
  best(group: string, scale: number, revision?: number): CacheEntry<B> | undefined {
    let pool = this.inGroup(group);
    if (revision !== undefined && pool.length > 0) {
      const current = pool.filter((entry) => entry.revision === revision);
      if (current.length > 0) pool = current;
      else {
        const newest = Math.max(...pool.map((entry) => entry.revision));
        pool = pool.filter((entry) => entry.revision === newest);
      }
    }
    let best: CacheEntry<B> | undefined;
    for (const entry of pool) {
      if (Math.abs(entry.scale - scale) < 1e-6) return this.get(entry.key);
      if (!best || entry.scale > best.scale) best = entry;
    }
    return best && this.get(best.key);
  }

  /** Drops a group's bitmaps of revisions older than `revision`. */
  pruneOlder(group: string, revision: number) {
    for (const entry of this.inGroup(group)) {
      if (entry.revision < revision) this.delete(entry.key);
    }
  }

  /**
   * Moves entries to new keys without closing their bitmaps (pages moved to
   * other indices). `map` is called for every entry `select` accepts; the
   * others stay as they are. When two entries want one key, the more
   * recently used one wins.
   */
  rekey(select: (entry: CacheEntry<B>) => boolean, map: (entry: CacheEntry<B>) => Rekey) {
    const moving: CacheEntry<B>[] = [];
    for (const entry of this.entries.values()) if (select(entry)) moving.push(entry);
    for (const entry of moving) {
      this.entries.delete(entry.key);
      const members = this.groups.get(entry.group);
      members?.delete(entry.key);
      if (members?.size === 0) this.groups.delete(entry.group);
      this.used -= entry.bytes;
    }
    for (const entry of moving) {
      const next = map(entry);
      if (!next) {
        entry.bitmap.close();
        continue;
      }
      const moved: CacheEntry<B> = { ...entry, ...next };
      if (!moved.turn) delete moved.turn;
      const existing = this.entries.get(moved.key);
      if (existing) {
        this.entries.delete(existing.key);
        const others = this.groups.get(existing.group);
        others?.delete(existing.key);
        if (others?.size === 0) this.groups.delete(existing.group);
        this.used -= existing.bytes;
        existing.bitmap.close();
      }
      this.entries.set(moved.key, moved);
      let members = this.groups.get(moved.group);
      if (!members) this.groups.set(moved.group, (members = new Set()));
      members.add(moved.key);
      this.used += moved.bytes;
    }
  }

  deleteWhere(predicate: (entry: CacheEntry<B>) => boolean) {
    for (const entry of [...this.entries.values()]) {
      if (predicate(entry)) this.delete(entry.key);
    }
  }

  clear() {
    this.deleteWhere(() => true);
  }

  setBudget(budget: number) {
    this.budget = budget;
    this.evict();
  }

  private evict(keep?: string) {
    for (const key of this.entries.keys()) {
      if (this.used <= this.budget) return;
      if (key !== keep) this.delete(key);
    }
  }
}
