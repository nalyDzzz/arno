// SPDX-License-Identifier: GPL-3.0-or-later
// The comments panel (DESIGN.md 2.4): every annotation in the document with
// its text, author and date, grouped by page. Click jumps to it and selects
// it; Enter does too, F2 edits its text in place, Delete removes it, and the
// ⋯ button or a right-click opens the annotation menu. A filter hides kinds.
import { Ellipsis, ListFilter, MessageSquare, PenLine, Stamp } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { changeAnnotation, removeAnnotation } from "../annotate/actions";
import { shortPdfDate, formatPdfDate } from "../annotate/dates";
import { annotationMenu } from "../annotate/menus";
import { setMode } from "../annotate/mode";
import { annotateFor, useAnnotate, useTabAnnotate } from "../annotate/store";
import { DEFAULT_STYLES, colorCss, toolForAnnotation, TOOLS } from "../annotate/tools";
import { openContextMenu } from "../components/ContextMenu";
import { Button, Icon, IconButton, cx } from "../components/controls";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import { pageEdits } from "../document/pageEdits";
import type { Annotation, DocumentInfo } from "../lib/api/types";
import { onPagesChanged } from "../stores/edits";
import { controllerFor } from "../viewer/controllers";
import {
  CATEGORIES,
  commentText,
  commentTitle,
  countCategories,
  groupComments,
  stepEntry,
  type CommentCategory,
} from "./commentList";
import type { SidebarPanelProps } from "./Sidebar";
import styles from "./Comments.module.css";

export function CommentAuthor({ author }: Pick<Annotation, "author">) {
  return author.trim() ? <span className={styles.author}>{author}</span> : null;
}

interface Loaded {
  docId: string;
  byPage: ReadonlyMap<number, Annotation[]>;
  /** Pages read so far, from the first. */
  done: number;
}

/**
 * Reads every page's annotations once (from the shared cache where it has
 * them) and follows edits: a changed page is read again.
 */
function useDocComments(doc: DocumentInfo): Loaded | undefined {
  const [loaded, setLoaded] = useState<Loaded>();
  useEffect(() => {
    const source = pageEdits({ docId: doc.docId, hasForm: doc.hasForm }).annotations;
    const byPage = new Map<number, Annotation[]>();
    let live = true;
    let done = 0;
    let frame = 0;
    const publish = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (live) setLoaded({ docId: doc.docId, byPage: new Map(byPage), done });
      });
    };
    const take = (page: number, list: Annotation[]) => {
      if (byPage.get(page) === list) return;
      byPage.set(page, list);
      publish();
    };
    const read = (page: number) =>
      source.load(page).then(
        (list) => live && take(page, list),
        () => undefined,
      );
    void (async () => {
      for (let page = 0; page < doc.pageCount && live; page++) {
        const cached = source.get(page);
        if (cached) take(page, cached);
        else await read(page);
        done = page + 1;
        publish();
      }
    })();
    // A mounted page refreshes in the cache; an unmounted one is dropped
    // there and read again here.
    const stopSource = source.subscribe(() => {
      for (const page of byPage.keys()) {
        const list = source.get(page);
        if (list) take(page, list);
      }
    });
    const stopEdits = onPagesChanged((docId, pages) => {
      if (docId !== doc.docId) return;
      for (const page of pages) if (!source.has(page)) void read(page);
    });
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      stopSource();
      stopEdits();
    };
  }, [doc.docId, doc.hasForm, doc.pageCount]);
  return loaded?.docId === doc.docId ? loaded : undefined;
}

const hiddenByTab = new Map<string, Set<CommentCategory>>();

export function forgetCommentFilter(tabId: string) {
  hiddenByTab.delete(tabId);
}

/** Jumps to an annotation and selects it (in Annotate mode, where selection lives). */
export function showComment(tabId: string, page: number, annotation: Annotation) {
  controllerFor(tabId)?.revealRect(page, annotation.rect);
  setMode(tabId, "annotate");
  const store = useAnnotate.getState();
  if (annotateFor(tabId).tool !== "select") store.setTool(tabId, "select");
  store.select(tabId, { page, id: annotation.id }, false);
}

function entryIcon(annotation: Annotation) {
  if (annotation.subtype === "Stamp") return annotation.contents === "Signature" || annotation.contents === "Initials" ? PenLine : Stamp;
  const tool = toolForAnnotation(annotation);
  return tool ? TOOLS[tool].icon : MessageSquare;
}

export function Comments({ tabId, doc }: SidebarPanelProps) {
  const loaded = useDocComments(doc);
  const [hidden, setHidden] = useState<ReadonlySet<CommentCategory>>(() => hiddenByTab.get(tabId) ?? new Set());
  const [editing, setEditing] = useState<{ id: string; draft: string } | null>(null);
  const selected = useTabAnnotate(tabId).selected;
  const filter = useMenu();
  const list = useRef<HTMLDivElement>(null);
  const now = useMemo(() => new Date(), []);

  const byPage = loaded?.byPage;
  const groups = useMemo(
    () => (byPage ? groupComments(byPage, hidden, doc.pages) : []),
    [byPage, hidden, doc.pages],
  );
  const counts = useMemo(() => (byPage ? countCategories(byPage) : new Map<CommentCategory, number>()), [byPage]);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const shown = groups.reduce((sum, group) => sum + group.items.length, 0);
  const ids = groups.flatMap((group) => group.items.map((item) => item.id));
  const loading = !loaded || loaded.done < doc.pageCount;
  const canEdit = doc.permissions.annotate && !doc.needsRepair;

  // Keep the selected annotation's entry in view as the selection changes.
  useEffect(() => {
    if (!selected) return;
    list.current
      ?.querySelector(`[data-comment="${CSS.escape(selected.id)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const changeHidden = (next: Set<CommentCategory>) => {
    hiddenByTab.set(tabId, next);
    setHidden(next);
  };

  const focusEntry = (id: string | null) => {
    if (!id) return;
    list.current?.querySelector<HTMLElement>(`[data-comment="${CSS.escape(id)}"] [data-entry]`)?.focus();
  };

  const startEdit = (annotation: Annotation) => {
    if (!canEdit || !annotation.editable.contents || annotation.subtype === "Stamp") return;
    setEditing({ id: annotation.id, draft: annotation.contents });
  };

  const saveEdit = (page: number, annotation: Annotation) => {
    if (!editing) return;
    const contents = editing.draft;
    setEditing(null);
    if (contents !== annotation.contents) void changeAnnotation(doc.docId, page, annotation.id, { contents });
    requestAnimationFrame(() => focusEntry(annotation.id));
  };

  const menuFor = (page: number, annotation: Annotation): MenuEntry[] =>
    annotationMenu(tabId, doc, page, annotation).map((item) =>
      item.type !== "separator" && item.type !== "header" && item.id === "edit"
        ? {
            ...item,
            label: annotation.contents ? "Edit text" : "Add text",
            disabled: !canEdit || !annotation.editable.contents,
            onSelect: () => startEdit(annotation),
          }
        : item,
    );

  const onEntryKey = (event: KeyboardEvent, page: number, annotation: Annotation) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusEntry(stepEntry(ids, annotation.id, event.key));
    } else if (event.key === "F2") {
      event.preventDefault();
      startEdit(annotation);
    } else if (event.key === "Delete") {
      event.preventDefault();
      if (canEdit && !annotation.readOnly) {
        const next = stepEntry(ids, annotation.id, "ArrowDown");
        void removeAnnotation(doc.docId, page, annotation.id, tabId).then(() =>
          requestAnimationFrame(() => focusEntry(next === annotation.id ? stepEntry(ids, annotation.id, "ArrowUp") : next)),
        );
      }
    }
  };

  const filterItems: MenuEntry[] = [
    ...CATEGORIES.filter((category) => counts.has(category.id) || hidden.has(category.id)).map(
      (category): MenuEntry => ({
        id: category.id,
        label: category.label,
        shortcut: String(counts.get(category.id) ?? 0),
        checked: !hidden.has(category.id),
        onSelect: () => {
          const next = new Set(hidden);
          if (next.has(category.id)) next.delete(category.id);
          else next.add(category.id);
          changeHidden(next);
        },
      }),
    ),
    { type: "separator", id: "s" },
    { id: "all", label: "Show all", disabled: hidden.size === 0, onSelect: () => changeHidden(new Set()) },
  ];

  const summary = loading
    ? `Reading page ${Math.min((loaded?.done ?? 0) + 1, doc.pageCount)} of ${doc.pageCount}…`
    : hidden.size > 0
      ? `${shown} of ${total} shown`
      : total === 1
        ? "1 comment"
        : `${total} comments`;

  return (
    <div className={styles.panel}>
      <div className={styles.bar}>
        <span className={styles.summary} aria-live="polite">
          {summary}
        </span>
        <IconButton
          icon={ListFilter}
          small
          label="Filter comments"
          pressed={hidden.size > 0}
          aria-haspopup="menu"
          inert={total === 0 && hidden.size === 0}
          onClick={(event) => filter.toggle(event.currentTarget)}
        />
        {filter.anchor && (
          <Menu anchor={filter.anchor} label="Filter comments" items={filterItems} align="end" onClose={filter.close} />
        )}
      </div>
      <div ref={list} className={styles.list} role="list" aria-label="Comments" aria-busy={loading}>
        {!loading && total === 0 && (
          <p className={styles.empty}>
            No comments yet. Select text to highlight it, or switch to Annotate to add notes and drawings.
          </p>
        )}
        {!loading && total > 0 && shown === 0 && (
          <div className={styles.empty}>
            <p>No comments match the filter.</p>
            <Button variant="subtle" onClick={() => changeHidden(new Set())}>
              Show all
            </Button>
          </div>
        )}
        {groups.map((group) => (
          <section key={group.page} className={styles.group} aria-label={group.label}>
            <h3 className={styles.pageHeading}>
              <span>{group.label}</span>
              <span className={styles.count}>{group.items.length}</span>
            </h3>
            {group.items.map((annotation) => {
              const isSelected = selected?.page === group.page && selected.id === annotation.id;
              const text = commentText(annotation);
              const title = commentTitle(annotation);
              const date = shortPdfDate(annotation.modified, now);
              const locked = annotation.lockedReason;
              const swatch = annotation.subtype !== "Stamp";
              const onContext = (event: MouseEvent) =>
                openContextMenu(event, "Annotation", menuFor(group.page, annotation));
              if (editing?.id === annotation.id) {
                return (
                  <div key={annotation.id} role="listitem" className={cx(styles.entry, styles.editing)} data-comment={annotation.id}>
                    <textarea
                      className={styles.editor}
                      aria-label={`${title} text`}
                      value={editing.draft}
                      autoFocus
                      rows={3}
                      onChange={(event) => setEditing({ id: annotation.id, draft: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          setEditing(null);
                          requestAnimationFrame(() => focusEntry(annotation.id));
                        } else if (event.key === "Enter" && event.ctrlKey) {
                          event.preventDefault();
                          saveEdit(group.page, annotation);
                        }
                      }}
                    />
                    <div className={styles.editActions}>
                      <Button variant="subtle" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                      <Button variant="primary" onClick={() => saveEdit(group.page, annotation)}>
                        Save
                      </Button>
                    </div>
                  </div>
                );
              }
              return (
                <div
                  key={annotation.id}
                  role="listitem"
                  className={cx(styles.entry, isSelected && styles.selected)}
                  data-comment={annotation.id}
                  onContextMenu={onContext}
                >
                  <button
                    type="button"
                    className={styles.main}
                    data-entry
                    aria-current={isSelected || undefined}
                    title={locked ?? undefined}
                    onClick={() => showComment(tabId, group.page, annotation)}
                    onDoubleClick={() => startEdit(annotation)}
                    onKeyDown={(event) => onEntryKey(event, group.page, annotation)}
                  >
                    <span className={styles.head}>
                      <span
                        className={styles.kindIcon}
                        style={swatch ? { color: colorCss(annotation.color ?? DEFAULT_STYLES.note.color) } : undefined}
                        aria-hidden="true"
                      >
                        <Icon icon={entryIcon(annotation)} size={14} />
                      </span>
                      <span className={styles.kind}>{title}</span>
                      {date && (
                        <time className={styles.date} title={formatPdfDate(annotation.modified)}>
                          {date}
                        </time>
                      )}
                    </span>
                    {text && <span className={styles.text}>{text}</span>}
                    <CommentAuthor author={annotation.author} />
                  </button>
                  <IconButton
                    icon={Ellipsis}
                    small
                    label={`More actions for ${title.toLowerCase()}`}
                    tip="More actions"
                    tipAlign="end"
                    className={styles.more}
                    tabIndex={-1}
                    aria-haspopup="menu"
                    onClick={(event) => {
                      const box = event.currentTarget.getBoundingClientRect();
                      openContextMenu(
                        { clientX: box.left, clientY: box.bottom + 2, preventDefault() {}, stopPropagation() {} },
                        "Annotation",
                        menuFor(group.page, annotation),
                      );
                    }}
                  />
                </div>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}
