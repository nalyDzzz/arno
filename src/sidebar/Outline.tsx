// SPDX-License-Identifier: GPL-3.0-or-later
// The outline panel (DESIGN.md 2.4): the document's bookmarks as a tree.
// Click or Enter goes to an entry; the entry holding the current page has an
// accent bar. Expanded entries are remembered per tab.
import { ChevronRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { handleDocumentError } from "../app/documentErrors";
import { useUi } from "../app/ui";
import { openContextMenu } from "../components/ContextMenu";
import { Icon, cx } from "../components/controls";
import { getOutline } from "../lib/api";
import type { OutlineItem } from "../lib/api/types";
import { controllerFor } from "../viewer/controllers";
import { onForgetDocument } from "../viewer/engine";
import { onPageListChange, usePageListVersion } from "../document/pageListEvents";
import type { SidebarPanelProps } from "./Sidebar";
import {
  buildTree,
  currentEntry,
  expandAll,
  initialExpanded,
  treeKey,
  visibleRows,
  type OutlineNode,
} from "./outlineTree";
import styles from "./Sidebar.module.css";

// Outlines are read once per document, and again after the page list
// changed: their destinations name pages by index.
const outlines = new Map<string, Promise<OutlineItem[]>>();
onForgetDocument((docId) => outlines.delete(docId));
onPageListChange(({ docId }) => outlines.delete(docId));

function loadOutline(docId: string) {
  let pending = outlines.get(docId);
  if (!pending) {
    pending = getOutline(docId);
    pending.catch(() => outlines.delete(docId));
    outlines.set(docId, pending);
  }
  return pending;
}

const expandedByTab = new Map<string, Set<string>>();

export function forgetOutline(tabId: string) {
  expandedByTab.delete(tabId);
}

/** Goes to an outline entry: its page and position, or (after asking) its link. */
export function openOutlineEntry(tabId: string, item: OutlineItem) {
  if (item.dest) controllerFor(tabId)?.jumpToDestination(item.dest);
  else if (item.uri) useUi.getState().confirmLink(item.uri);
}

type Loaded = { docId: string; items: OutlineItem[] } | { docId: string; failed: true };

export function Outline({ tabId, doc, view }: SidebarPanelProps) {
  const [loaded, setLoaded] = useState<Loaded>();
  const pageListVersion = usePageListVersion((state) => state.byDoc[doc.docId] ?? 0);
  useEffect(() => {
    let live = true;
    loadOutline(doc.docId).then(
      (items) => live && setLoaded({ docId: doc.docId, items }),
      (error: unknown) => {
        if (!live) return;
        handleDocumentError(doc.docId, error);
        setLoaded({ docId: doc.docId, failed: true });
      },
    );
    return () => {
      live = false;
    };
  }, [doc.docId, pageListVersion]);

  const items = loaded?.docId === doc.docId && "items" in loaded ? loaded.items : undefined;
  const failed = loaded?.docId === doc.docId && "failed" in loaded;
  if (failed) return <p className={styles.empty}>Recto couldn't read this outline.</p>;
  if (!items) return <div className={styles.list} />;
  if (items.length === 0) return <p className={styles.empty}>This document's outline is empty.</p>;
  return <OutlineTreeView tabId={tabId} items={items} page={view.page} />;
}

function OutlineTreeView({ tabId, items, page }: { tabId: string; items: OutlineItem[]; page: number }) {
  const tree = useMemo(() => buildTree(items), [items]);
  const [expanded, setExpandedState] = useState<Set<string>>(
    () => expandedByTab.get(tabId) ?? initialExpanded(tree),
  );
  const setExpanded = (next: Set<string>) => {
    expandedByTab.set(tabId, next);
    setExpandedState(next);
  };
  const rows = useMemo(() => visibleRows(tree, expanded), [tree, expanded]);
  const current = currentEntry(tree, expanded, page);
  const [focusId, setFocusId] = useState<string>();
  // The roving tab stop: the focused row, else the current entry, else the first.
  const tabStop =
    (focusId && rows.some((row) => row.id === focusId) ? focusId : undefined) ?? current ?? rows[0]?.id;
  const list = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);

  useEffect(() => {
    if (!moveFocus.current || !tabStop) return;
    moveFocus.current = false;
    const row = list.current?.querySelector<HTMLElement>(`[data-id="${tabStop}"]`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [tabStop, rows]);

  // Keep the current entry in view as the reader moves through the document.
  useEffect(() => {
    if (!current || list.current?.contains(document.activeElement)) return;
    list.current?.querySelector(`[data-id="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current]);

  const focusRow = (id: string) => {
    moveFocus.current = true;
    setFocusId(id);
  };

  const toggle = (node: OutlineNode) => {
    const next = new Set(expanded);
    if (next.has(node.id)) {
      next.delete(node.id);
      // Folding away the focused row moves focus to the folded entry.
      if (tabStop?.startsWith(`${node.id}.`)) focusRow(node.id);
    } else next.add(node.id);
    setExpanded(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!tabStop || event.altKey || event.ctrlKey || event.metaKey) return;
    const result = treeKey(tree, expanded, tabStop, event.key);
    if (!result) return;
    event.preventDefault();
    event.stopPropagation();
    if (result.expanded) setExpanded(result.expanded);
    if (result.focus) focusRow(result.focus);
    if (result.activate) openOutlineEntry(tabId, tree.nodes.get(result.activate)!.item);
  };

  // The full title as a tooltip, only when the row cuts it off.
  const onPointerEnter = (event: PointerEvent<HTMLElement>) => {
    const title = event.currentTarget.querySelector<HTMLElement>(`.${styles.entryTitle}`);
    if (!title) return;
    if (title.scrollWidth > title.clientWidth) event.currentTarget.title = title.textContent ?? "";
    else event.currentTarget.removeAttribute("title");
  };

  return (
    <div ref={list} className={cx(styles.list, styles.tree)} role="tree" aria-label="Outline" onKeyDown={onKeyDown}>
      {rows.map((node) => {
        const parent = node.children.length > 0;
        const open = expanded.has(node.id);
        return (
          <div
            key={node.id}
            role="treeitem"
            aria-level={node.level}
            aria-setsize={node.siblings}
            aria-posinset={node.position}
            aria-expanded={parent ? open : undefined}
            aria-current={node.id === current ? "location" : undefined}
            tabIndex={node.id === tabStop ? 0 : -1}
            data-id={node.id}
            data-outline-entry
            className={cx(styles.entry, node.id === current && styles.currentEntry)}
            style={{ paddingLeft: `${(node.level - 1) * 16 + 4}px` }}
            onClick={() => {
              focusRow(node.id);
              openOutlineEntry(tabId, node.item);
            }}
            onPointerEnter={onPointerEnter}
            onContextMenu={(event) => {
              focusRow(node.id);
              openContextMenu(event, "Outline entry", [
                { id: "go", label: "Go to", onSelect: () => openOutlineEntry(tabId, node.item) },
                { type: "separator", id: "s1" },
                { id: "expand", label: "Expand all", onSelect: () => setExpanded(expandAll(tree, true)) },
                { id: "collapse", label: "Collapse all", onSelect: () => setExpanded(expandAll(tree, false)) },
              ]);
            }}
          >
            <span
              className={cx(styles.chevron, open && styles.open)}
              aria-hidden="true"
              onClick={(event) => {
                if (!parent) return;
                event.stopPropagation();
                focusRow(node.id);
                toggle(node);
              }}
            >
              {parent && <Icon icon={ChevronRight} />}
            </span>
            <span className={styles.entryTitle}>{node.item.title || "Untitled"}</span>
          </div>
        );
      })}
    </div>
  );
}
