// SPDX-License-Identifier: GPL-3.0-or-later
// The outline panel's tree as data (DESIGN.md 2.4): which rows show, the
// WAI-ARIA tree keyboard model, and which entry holds the current page.
// Nodes are named by their path ("0.2.1"), stable for a given outline.
import type { OutlineItem } from "../lib/api/types";

export interface OutlineNode {
  id: string;
  item: OutlineItem;
  /** 1 for top-level entries. */
  level: number;
  parent: string | null;
  children: string[];
  /** 1-based position among its siblings, and their count (aria-posinset/setsize). */
  position: number;
  siblings: number;
}

export interface OutlineTree {
  nodes: ReadonlyMap<string, OutlineNode>;
  roots: string[];
  /** Every node in document (pre-)order. */
  order: string[];
}

export function buildTree(items: readonly OutlineItem[]): OutlineTree {
  const nodes = new Map<string, OutlineNode>();
  const order: string[] = [];
  const visit = (list: readonly OutlineItem[], parent: string | null, level: number): string[] =>
    list.map((item, index) => {
      const id = parent === null ? String(index) : `${parent}.${index}`;
      const node: OutlineNode = {
        id,
        item,
        level,
        parent,
        children: [],
        position: index + 1,
        siblings: list.length,
      };
      nodes.set(id, node);
      order.push(id);
      node.children = visit(item.children, id, level + 1);
      return id;
    });
  const roots = visit(items, null, 1);
  return { nodes, roots, order };
}

/** Entries expanded when an outline is first shown: a lone top entry opens. */
export function initialExpanded(tree: OutlineTree): Set<string> {
  const only = tree.roots.length === 1 ? tree.nodes.get(tree.roots[0]!) : undefined;
  return new Set(only && only.children.length > 0 ? [only.id] : []);
}

/** Rows on screen: every node whose ancestors are all expanded, in order. */
export function visibleRows(tree: OutlineTree, expanded: ReadonlySet<string>): OutlineNode[] {
  const rows: OutlineNode[] = [];
  const walk = (ids: readonly string[]) => {
    for (const id of ids) {
      const node = tree.nodes.get(id)!;
      rows.push(node);
      if (expanded.has(id)) walk(node.children);
    }
  };
  walk(tree.roots);
  return rows;
}

/**
 * The entry holding `page`: the last one in document order that starts on or
 * before it. When that entry is folded away, its nearest visible ancestor.
 */
export function currentEntry(
  tree: OutlineTree,
  expanded: ReadonlySet<string>,
  page: number,
): string | undefined {
  let found: string | undefined;
  for (const id of tree.order) {
    const start = tree.nodes.get(id)!.item.dest?.pageIndex;
    if (start !== undefined && start <= page) found = id;
  }
  let id = found;
  while (id !== undefined) {
    const parent = tree.nodes.get(id)!.parent;
    let hidden = false;
    for (let up = parent; up !== null; up = tree.nodes.get(up)!.parent) {
      if (!expanded.has(up)) hidden = true;
    }
    if (!hidden) return id;
    id = parent ?? undefined;
  }
  return undefined;
}

export interface TreeKeyResult {
  focus?: string;
  expanded?: Set<string>;
  /** Enter: go to this entry's destination. */
  activate?: string;
}

/**
 * What a key does in the tree (WAI-ARIA tree view pattern). Returns null for
 * keys the tree does not handle.
 */
export function treeKey(
  tree: OutlineTree,
  expanded: ReadonlySet<string>,
  focus: string,
  key: string,
): TreeKeyResult | null {
  const rows = visibleRows(tree, expanded);
  const index = rows.findIndex((row) => row.id === focus);
  const node = tree.nodes.get(focus);
  if (index < 0 || !node) return rows.length > 0 ? { focus: rows[0]!.id } : null;
  const isParent = node.children.length > 0;
  switch (key) {
    case "ArrowDown":
      return { focus: rows[Math.min(rows.length - 1, index + 1)]!.id };
    case "ArrowUp":
      return { focus: rows[Math.max(0, index - 1)]!.id };
    case "Home":
      return { focus: rows[0]!.id };
    case "End":
      return { focus: rows[rows.length - 1]!.id };
    case "ArrowRight":
      if (!isParent) return {};
      if (!expanded.has(focus)) return { expanded: new Set(expanded).add(focus) };
      return { focus: node.children[0]! };
    case "ArrowLeft": {
      if (isParent && expanded.has(focus)) {
        const next = new Set(expanded);
        next.delete(focus);
        return { expanded: next };
      }
      return node.parent === null ? {} : { focus: node.parent };
    }
    case "Enter":
      return { activate: focus };
    case "*": {
      const siblings = node.parent === null ? tree.roots : tree.nodes.get(node.parent)!.children;
      const next = new Set(expanded);
      for (const id of siblings) if (tree.nodes.get(id)!.children.length > 0) next.add(id);
      return { expanded: next };
    }
    default:
      if (key.length === 1 && key.trim()) return typeAhead(rows, index, key);
      return null;
  }
}

/** A printable character moves to the next row whose title starts with it. */
function typeAhead(rows: readonly OutlineNode[], index: number, key: string): TreeKeyResult {
  const lower = key.toLocaleLowerCase();
  for (let step = 1; step <= rows.length; step++) {
    const row = rows[(index + step) % rows.length]!;
    if (row.item.title.trim().toLocaleLowerCase().startsWith(lower)) return { focus: row.id };
  }
  return {};
}

/** Expand or collapse every entry with children. */
export function expandAll(tree: OutlineTree, open: boolean): Set<string> {
  return new Set(open ? tree.order.filter((id) => tree.nodes.get(id)!.children.length > 0) : []);
}
