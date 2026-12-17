// SPDX-License-Identifier: GPL-3.0-or-later
// Annotations over one page (DESIGN.md 2.3, 2.7): in Annotate mode, a
// focusable target per annotation, the selection frame with handles, the
// live preview while a tool drags, and in-place text editing. The page
// bitmap shows the real annotations; this layer only draws while something
// is changing. Everything is in page points times --s.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import type { Annotation, DocumentInfo, NewAnnotation, Point, Quad, Rect } from "../lib/api/types";
import { openContextMenu } from "../components/ContextMenu";
import { cx } from "../components/controls";
import { pageEdits } from "../document/pageEdits";
import { usePageData } from "../viewer/documentData";
import type { Rotation } from "../viewer/layout";
import { pagePx, rectStyle } from "../viewer/textLayout";
import { useViews } from "../stores/views";
import { useSignatures, currentSignature, placeSignature } from "../signature/library";
import { addAnnotation, changeAnnotation, measureHelvetica, quadsFor, removeAnnotation } from "./actions";
import { AnnotationShape } from "./AnnotationShape";
import {
  defaultShape,
  inkAnnotation,
  markupAnnotation,
  noteAnnotation,
  selectionFrame,
  shapeAnnotation,
  textBoxAnnotation,
  textBoxRect,
} from "./build";
import { CORNER_HANDLES, HANDLES, handlePoint, lineRect, sameRect, type Handle } from "./geometry";
import {
  IDLE,
  beginDraw,
  beginEndpoint,
  beginMarkup,
  beginMove,
  beginResize,
  drawnRect,
  movePointer,
  nudge,
  releasePointer,
  type Gesture,
  type Outcome,
} from "./gesture";
import { clientToPage, setGestureCancel } from "./hit";
import { annotationMenu, openAnnotation } from "./menus";
import { NoteEditor } from "./NoteEditor";
import { PropertiesPopover } from "./PropertiesPopover";
import { useAnnotate, useTabAnnotate, type Editing } from "./store";
import { annotationKind, isMarkupTool, isShapeTool, type ToolStyle } from "./tools";
import styles from "./Annotate.module.css";

const NONE: Annotation[] = [];
/** Pointer travel, in CSS pixels, that turns a press into a drag. */
const DRAG_PX = 4;
/** Arrow-key nudges are saved as one change after this pause. */
const NUDGE_COMMIT_MS = 600;

export interface AnnotationLayerProps {
  tabId: string;
  doc: DocumentInfo;
  pageIndex: number;
  /** Unrotated surface size in CSS pixels. */
  width: number;
  height: number;
  scale: number;
  rotation: Rotation;
}

/** What stays drawn after a change is sent, until the page's list refreshes. */
interface Ghost {
  list: Annotation[];
  shape: Parameters<typeof AnnotationShape>[0];
  hide?: string;
}

function canResize(annotation: Annotation) {
  return !["Text", "Highlight", "Underline", "StrikeOut", "Squiggly"].includes(annotation.subtype);
}

export function describeAnnotation(annotation: Annotation) {
  const parts = [annotationKind(annotation)];
  if (annotation.author) parts.push(`by ${annotation.author}`);
  let text = parts.join(" ");
  if (annotation.contents) text += `: ${annotation.contents.slice(0, 120)}`;
  return text;
}

export function AnnotationLayer({ tabId, doc, pageIndex, width, height, scale, rotation }: AnnotationLayerProps) {
  const docId = doc.docId;
  const annotations = usePageData(pageEdits(doc).annotations, pageIndex) ?? NONE;
  const mode = useViews((state) => state.views[tabId]?.mode ?? "read");
  const tab = useTabAnnotate(tabId);
  const toolStyles = useAnnotate((state) => state.styles);
  const lockedMap = useAnnotate((state) => state.locked);
  const annotate = mode === "annotate";
  const canAnnotate = doc.permissions.annotate && !doc.needsRepair;
  const page = { width: width / scale, height: height / scale };

  const layer = useRef<HTMLDivElement>(null);
  const [gesture, setGestureState] = useState<Gesture>(IDLE);
  const live = useRef<{ gesture: Gesture; pointer: number | null }>({ gesture: IDLE, pointer: null });
  const [markupQuads, setMarkupQuads] = useState<{ quads: Quad[]; tool: string } | null>(null);
  const markupRequest = useRef<{ busy: boolean; next: Gesture | null }>({ busy: false, next: null });
  const [ghost, setGhost] = useState<Ghost | null>(null);
  const [nudged, setNudged] = useState<{ id: string; rect: Rect } | null>(null);
  const nudgeTimer = useRef<number | undefined>(undefined);
  const placing = useRef<Point | null>(null);
  const noteAnchor = useRef<HTMLDivElement>(null);

  const selected =
    annotate && tab.selected?.page === pageIndex
      ? annotations.find((annotation) => annotation.id === tab.selected!.id)
      : undefined;

  // The selection went away (undo, deleted elsewhere): drop it.
  const selectedMissing = annotate && tab.selected?.page === pageIndex && annotations !== NONE && !selected;
  useEffect(() => {
    if (selectedMissing) useAnnotate.getState().select(tabId, null);
  }, [selectedMissing, tabId]);

  // Focus follows the selection, so Delete, Enter and the arrows act on it.
  const selectedId = selected?.id;
  useEffect(() => {
    if (!selectedId) return;
    const target = layer.current?.querySelector<HTMLElement>(`[data-annot="${CSS.escape(selectedId)}"]`);
    if (target && document.activeElement !== target && !document.activeElement?.closest("[role=dialog]")) {
      target.focus({ preventScroll: true });
    }
  }, [selectedId]);

  useEffect(() => () => window.clearTimeout(nudgeTimer.current), []);

  const setGesture = (next: Gesture) => {
    live.current.gesture = next;
    setGestureState(next);
  };

  const toPage = (event: { clientX: number; clientY: number }): Point => {
    const pageElement = layer.current!.closest<HTMLElement>("[data-page]")!;
    return clientToPage(pageElement, event.clientX, event.clientY, rotation, scale);
  };

  const begin = (event: PointerEvent<HTMLElement>, next: Gesture) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    live.current.pointer = event.pointerId;
    setGesture(next);
    setGestureCancel(() => {
      live.current.pointer = null;
      setGesture(IDLE);
      setMarkupQuads(null);
    });
  };

  const requestMarkup = (current: Gesture) => {
    if (current.kind !== "markup" || !current.moved) return;
    const state = markupRequest.current;
    if (state.busy) {
      state.next = current;
      return;
    }
    state.busy = true;
    void quadsFor(docId, { pageIndex, from: current.from, to: current.to })
      .then(
        (quads) => {
          if (live.current.gesture.kind === "markup") setMarkupQuads({ quads, tool: current.tool });
        },
        () => {},
      )
      .finally(() => {
        state.busy = false;
        const next = state.next;
        state.next = null;
        if (next && live.current.gesture.kind === "markup") requestMarkup(live.current.gesture);
      });
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (live.current.pointer !== event.pointerId) return;
    const options = { shift: event.shiftKey, threshold: DRAG_PX / scale, page };
    let next = live.current.gesture;
    const samples =
      next.kind === "draw" && next.tool === "pen" ? (event.nativeEvent.getCoalescedEvents?.() ?? []) : [];
    if (samples.length > 1) {
      for (const sample of samples) next = movePointer(next, toPage(sample), options);
    } else {
      next = movePointer(next, toPage(event), options);
    }
    setGesture(next);
    if (next.kind === "markup") requestMarkup(next);
  };

  const finish = (event: PointerEvent<HTMLElement>) => {
    if (live.current.pointer !== event.pointerId) return;
    live.current.pointer = null;
    setGestureCancel(null);
    const outcome = event.type === "pointercancel" ? { kind: "none" as const } : releasePointer(live.current.gesture);
    setGesture(IDLE);
    void commit(outcome);
  };

  const showGhost = (shape: Ghost["shape"], hide?: string) => {
    setGhost({ list: annotations, shape, hide });
    window.setTimeout(() => setGhost((current) => (current?.shape === shape ? null : current)), 2500);
  };

  const create = (draft: NewAnnotation | null) => {
    if (!draft) return;
    showGhost({ annotation: { ...draft, color: draft.color!, opacity: draft.opacity ?? 1, contents: draft.contents ?? "" } });
    void addAnnotation(docId, pageIndex, draft);
  };

  const styleFor = (tool: keyof typeof toolStyles): ToolStyle => toolStyles[tool];

  async function commit(outcome: Outcome) {
    switch (outcome.kind) {
      case "none":
        return;
      case "drawn":
        if (outcome.tool === "pen") create(inkAnnotation(outcome.points, styleFor("pen")));
        else
          create(
            shapeAnnotation(outcome.tool, outcome.points[0]!, outcome.points[outcome.points.length - 1]!, styleFor(outcome.tool)),
          );
        return;
      case "click":
        if (outcome.tool === "pen") create(inkAnnotation([outcome.at], styleFor("pen")));
        else if (isShapeTool(outcome.tool)) create(defaultShape(outcome.tool, outcome.at, styleFor(outcome.tool), page));
        return;
      case "markup": {
        let quads: Quad[] = [];
        try {
          quads = await quadsFor(docId, { pageIndex, from: outcome.from, to: outcome.to });
        } catch {
          // Treated as no text below.
        }
        setMarkupQuads(null);
        const draft = markupAnnotation(outcome.tool, quads, styleFor(outcome.tool));
        if (draft) create(draft);
        return;
      }
      case "moved":
      case "resized": {
        const annotation = annotations.find((item) => item.id === outcome.id);
        if (!annotation || sameRect(annotation.rect, outcome.rect)) return;
        showGhost({ annotation, to: outcome.rect }, annotation.id);
        await changeAnnotation(docId, pageIndex, outcome.id, { rect: outcome.rect });
        return;
      }
      case "line": {
        const annotation = annotations.find((item) => item.id === outcome.id);
        if (!annotation) return;
        const arrows = annotation.lineEndings?.some((ending) => ending !== "None") ?? false;
        const rect = lineRect(outcome.line, annotation.strokeWidth ?? 1, arrows);
        showGhost({ annotation: { ...annotation, line: outcome.line, rect } }, annotation.id);
        await changeAnnotation(docId, pageIndex, outcome.id, { line: outcome.line, rect });
        return;
      }
    }
  }

  // ---------------------------------------------------------- Creation surface

  const tool = tab.tool;
  const creating = annotate && canAnnotate && tool !== "select";

  const onSurfaceDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const at = toPage(event);
    if (isMarkupTool(tool)) begin(event, beginMarkup(tool, pageIndex, at));
    else if (tool === "pen" || isShapeTool(tool)) begin(event, beginDraw(tool, pageIndex, at));
    else {
      event.preventDefault();
      placing.current = at;
    }
  };

  const onSurfaceUp = (event: PointerEvent<HTMLDivElement>) => {
    if (live.current.pointer === event.pointerId) {
      finish(event);
      return;
    }
    const at = placing.current;
    placing.current = null;
    if (!at || event.button !== 0) return;
    const store = useAnnotate.getState();
    if (tool === "note") {
      store.setTool(tabId, "select");
      store.setEditing(tabId, { kind: "note", page: pageIndex, at });
    } else if (tool === "textbox") {
      store.setTool(tabId, "select");
      store.setEditing(tabId, { kind: "textbox", page: pageIndex, at });
    } else if (tool === "signature") {
      const placement = { tabId, docId, page: pageIndex, at, pageSize: page };
      const signature = currentSignature();
      if (signature) void placeSignature(signature, placement);
      else useSignatures.getState().openDialog("signature", placement);
    }
  };

  // ------------------------------------------------------------ Selection

  const onTargetDown = (event: PointerEvent<HTMLDivElement>, annotation: Annotation) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    const store = useAnnotate.getState();
    if (tab.selected?.id !== annotation.id) store.select(tabId, { page: pageIndex, id: annotation.id });
    event.currentTarget.focus({ preventScroll: true });
    if (annotation.readOnly || !canAnnotate) {
      event.preventDefault();
      return;
    }
    begin(event, beginMove(pageIndex, annotation.id, nudgedRect(annotation), toPage(event)));
  };

  const onHandleDown = (event: PointerEvent<HTMLDivElement>, annotation: Annotation, handle: Handle) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    begin(
      event,
      beginResize(pageIndex, annotation.id, annotation.rect, handle, toPage(event), annotation.subtype === "Stamp"),
    );
  };

  const onEndpointDown = (event: PointerEvent<HTMLDivElement>, annotation: Annotation, end: 0 | 1) => {
    if (event.button !== 0 || !annotation.line) return;
    event.stopPropagation();
    begin(event, beginEndpoint(pageIndex, annotation.id, annotation.line, end));
  };

  const nudgedRect = (annotation: Annotation) =>
    nudged?.id === annotation.id ? nudged.rect : annotation.rect;

  const onTargetKey = (event: KeyboardEvent<HTMLDivElement>, annotation: Annotation) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const editable = canAnnotate && !annotation.readOnly;
    if (event.key.startsWith("Arrow")) {
      event.preventDefault();
      if (!editable) return;
      const rect = nudge(nudgedRect(annotation), event.key, event.shiftKey, page, rotation);
      if (!rect) return;
      setNudged({ id: annotation.id, rect });
      window.clearTimeout(nudgeTimer.current);
      nudgeTimer.current = window.setTimeout(() => {
        showGhost({ annotation, to: rect }, annotation.id);
        void changeAnnotation(docId, pageIndex, annotation.id, { rect }).finally(() => setNudged(null));
      }, NUDGE_COMMIT_MS);
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      if (editable) void removeAnnotation(docId, pageIndex, annotation.id, tabId);
    } else if (event.key === "Enter" || event.key === "F2") {
      event.preventDefault();
      openAnnotation(tabId, pageIndex, annotation, "edit");
    }
  };

  // ------------------------------------------------------------- Drawing

  const activeId =
    gesture.kind === "move" || gesture.kind === "resize" || gesture.kind === "endpoint" ? gesture.id : undefined;
  const ghostVisible = ghost && ghost.list === annotations ? ghost : null;

  const previews: ReactNode[] = [];
  if (gesture.kind === "draw" && gesture.moved) {
    const s = styleFor(gesture.tool);
    if (gesture.tool === "pen") {
      previews.push(
        <AnnotationShape
          key="draft"
          annotation={{ subtype: "Ink", rect: drawnRect(gesture), inkPaths: [gesture.points], ...s, contents: "" }}
        />,
      );
    } else {
      const draft = shapeAnnotation(gesture.tool, gesture.points[0]!, gesture.points[gesture.points.length - 1]!, s);
      if (draft) previews.push(<AnnotationShape key="draft" annotation={{ ...draft, ...s, contents: "" }} />);
    }
  }
  if (gesture.kind === "markup" && markupQuads) {
    const s = styleFor(gesture.tool);
    const draft = markupAnnotation(gesture.tool, markupQuads.quads, s);
    if (draft) previews.push(<AnnotationShape key="markup" annotation={{ ...draft, ...s, contents: "" }} />);
  }
  if (activeId) {
    const annotation = annotations.find((item) => item.id === activeId);
    if (annotation && gesture.kind !== "idle" && "moved" in gesture && gesture.moved) {
      if (gesture.kind === "endpoint") {
        const arrows = annotation.lineEndings?.some((ending) => ending !== "None") ?? false;
        previews.push(
          <AnnotationShape
            key="active"
            annotation={{ ...annotation, line: gesture.line, rect: lineRect(gesture.line, annotation.strokeWidth ?? 1, arrows) }}
          />,
        );
      } else if (gesture.kind === "move" || gesture.kind === "resize") {
        previews.push(<AnnotationShape key="active" annotation={annotation} to={gesture.rect} />);
      }
    }
  }
  if (nudged && !activeId) {
    const annotation = annotations.find((item) => item.id === nudged.id);
    if (annotation) previews.push(<AnnotationShape key="nudge" annotation={annotation} to={nudged.rect} />);
  }
  if (ghostVisible) previews.push(<AnnotationShape key="ghost" {...ghostVisible.shape} />);

  const frameRect = (annotation: Annotation): Rect => {
    if ((gesture.kind === "move" || gesture.kind === "resize") && gesture.id === annotation.id) return gesture.rect;
    if (gesture.kind === "endpoint" && gesture.id === annotation.id) {
      const arrows = annotation.lineEndings?.some((ending) => ending !== "None") ?? false;
      return lineRect(gesture.line, annotation.strokeWidth ?? 1, arrows);
    }
    return nudgedRect(annotation);
  };

  const editing = tab.editing?.page === pageIndex ? tab.editing : null;
  const noteRect = (target: Editing): Rect => {
    const annotation = target.id ? annotations.find((item) => item.id === target.id) : undefined;
    return annotation?.rect ?? { x: target.at.x - 10, y: target.at.y - 10, width: 20, height: 20 };
  };
  const interactive = annotate && tool === "select";

  return (
    <div
      ref={layer}
      className={cx(styles.layer, interactive && styles.interactive)}
      data-annotation-layer
      data-no-text-select={creating || undefined}
    >
      {annotate &&
        annotations.map((annotation) => {
          const isSelected = annotation.id === selected?.id;
          const rect = isSelected ? frameRect(annotation) : annotation.rect;
          return (
            <div
              key={annotation.id}
              role="button"
              tabIndex={interactive ? 0 : -1}
              aria-label={describeAnnotation(annotation)}
              aria-pressed={isSelected}
              data-annot={annotation.id}
              data-no-text-select
              className={cx(styles.target, isSelected && styles.selected)}
              style={rectStyle(selectionFrame(rect))}
              onPointerDown={(event) => onTargetDown(event, annotation)}
              onPointerMove={onPointerMove}
              onPointerUp={finish}
              onPointerCancel={finish}
              onDoubleClick={() => openAnnotation(tabId, pageIndex, annotation, "edit")}
              onKeyDown={(event) => onTargetKey(event, annotation)}
              onContextMenu={(event) => {
                useAnnotate.getState().select(tabId, { page: pageIndex, id: annotation.id });
                openContextMenu(event, "Annotation", annotationMenu(tabId, doc, pageIndex, annotation));
              }}
            />
          );
        })}
      {!annotate && <ReadModeNotes tabId={tabId} doc={doc} pageIndex={pageIndex} annotations={annotations} />}
      {previews.length > 0 && (
        <svg
          className={styles.preview}
          viewBox={`0 0 ${page.width} ${page.height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {previews}
        </svg>
      )}
      {selected && (
        <SelectionHandles
          annotation={selected}
          rect={frameRect(selected)}
          line={gesture.kind === "endpoint" && gesture.id === selected.id ? gesture.line : selected.line}
          rotation={rotation}
          movable={canAnnotate && !selected.readOnly && interactive}
          onHandleDown={(event, handle) => onHandleDown(event, selected, handle)}
          onEndpointDown={(event, end) => onEndpointDown(event, selected, end)}
          onPointerMove={onPointerMove}
          onPointerUp={finish}
        />
      )}
      {creating && (
        <div
          className={cx(styles.surface, isMarkupTool(tool) ? styles.textCursor : styles.crosshair)}
          data-no-text-select
          onPointerDown={onSurfaceDown}
          onPointerMove={onPointerMove}
          onPointerUp={onSurfaceUp}
          onPointerCancel={finish}
        />
      )}
      {editing?.kind === "textbox" && (
        <TextBoxEditor
          key={`${editing.id ?? "new"}-${editing.at.x}-${editing.at.y}`}
          tabId={tabId}
          docId={docId}
          editing={editing}
          annotation={editing.id ? annotations.find((item) => item.id === editing.id) : undefined}
          style={styleFor("textbox")}
          page={page}
        />
      )}
      {editing?.kind === "note" && (
        <>
          <div ref={noteAnchor} className={styles.noteAnchor} style={rectStyle(noteRect(editing))} aria-hidden="true" />
          <NoteEditor
            key={`${editing.id ?? "new"}-${editing.at.x}-${editing.at.y}`}
            tabId={tabId}
            doc={doc}
            editing={editing}
            anchor={() => noteAnchor.current?.getBoundingClientRect() ?? null}
            annotation={editing.id ? annotations.find((item) => item.id === editing.id) : undefined}
            onCreate={(contents) =>
              addAnnotation(docId, pageIndex, noteAnnotation(editing.at, contents, styleFor("note"), page), { tabId })
            }
          />
        </>
      )}
      {selected && tab.properties && !editing && (
        <PropertiesPopover
          tabId={tabId}
          doc={doc}
          pageIndex={pageIndex}
          annotation={selected}
          styleLocked={Boolean(lockedMap[`${docId}|${selected.id}`])}
          anchor={() =>
            layer.current?.querySelector(`[data-annot="${CSS.escape(selected.id)}"]`)?.getBoundingClientRect() ?? null
          }
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------ Handles

const ROTATED_CURSOR: Record<Handle, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
};

function cursorFor(handle: Handle, rotation: Rotation) {
  if (rotation === 90 || rotation === 270) {
    const swapped: Record<Handle, Handle> = { n: "e", s: "w", e: "n", w: "s", ne: "nw", sw: "se", nw: "ne", se: "sw" };
    return ROTATED_CURSOR[swapped[handle]];
  }
  return ROTATED_CURSOR[handle];
}

function SelectionHandles({
  annotation,
  rect,
  line,
  rotation,
  movable,
  onHandleDown,
  onEndpointDown,
  onPointerMove,
  onPointerUp,
}: {
  annotation: Annotation;
  rect: Rect;
  line?: [Point, Point];
  rotation: Rotation;
  movable: boolean;
  onHandleDown: (event: PointerEvent<HTMLDivElement>, handle: Handle) => void;
  onEndpointDown: (event: PointerEvent<HTMLDivElement>, end: 0 | 1) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
}) {
  const frame = selectionFrame(rect);
  const resizable = movable && canResize(annotation);
  const isLine = annotation.subtype === "Line" && line;
  const handles = annotation.subtype === "Stamp" ? CORNER_HANDLES : HANDLES;
  return (
    <>
      <div
        className={cx(styles.frame, annotation.readOnly && styles.frameLocked)}
        style={rectStyle(frame)}
        aria-hidden="true"
      />
      {resizable &&
        !isLine &&
        handles.map((handle) => {
          const p = handlePoint(frame, handle);
          return (
            <div
              key={handle}
              className={styles.handle}
              data-no-text-select
              style={{ left: pagePx(p.x), top: pagePx(p.y), cursor: cursorFor(handle, rotation) } as CSSProperties}
              aria-hidden="true"
              onPointerDown={(event) => onHandleDown(event, handle)}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            />
          );
        })}
      {resizable &&
        isLine &&
        line.map((p, end) => (
          <div
            key={end}
            className={cx(styles.handle, styles.endpoint)}
            data-no-text-select
            style={{ left: pagePx(p.x), top: pagePx(p.y) }}
            aria-hidden="true"
            onPointerDown={(event) => onEndpointDown(event, end as 0 | 1)}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          />
        ))}
    </>
  );
}

// ------------------------------------------------------------ Read mode

/** Notes stay reachable while reading: click or Enter opens the note. */
function ReadModeNotes({
  tabId,
  doc,
  pageIndex,
  annotations,
}: {
  tabId: string;
  doc: DocumentInfo;
  pageIndex: number;
  annotations: Annotation[];
}) {
  const notes = annotations.filter((annotation) => annotation.subtype === "Text");
  if (notes.length === 0) return null;
  return (
    <>
      {notes.map((note) => (
        <div
          key={note.id}
          role="button"
          tabIndex={0}
          aria-label={`Open note. ${describeAnnotation(note)}`}
          className={cx(styles.target, styles.note)}
          data-annot={note.id}
          data-no-text-select
          style={rectStyle(note.rect)}
          onClick={() => openAnnotation(tabId, pageIndex, note, "edit")}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              openAnnotation(tabId, pageIndex, note, "edit");
            }
          }}
          onContextMenu={(event) => openContextMenu(event, "Annotation", annotationMenu(tabId, doc, pageIndex, note))}
        />
      ))}
    </>
  );
}

// ---------------------------------------------------------- Text boxes

function TextBoxEditor({
  tabId,
  docId,
  editing,
  annotation,
  style,
  page,
}: {
  tabId: string;
  docId: string;
  editing: Editing;
  annotation?: Annotation;
  style: ToolStyle;
  page: { width: number; height: number };
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(annotation?.contents ?? "");
  const done = useRef(false);
  const fontSize = annotation?.fontSize ?? style.fontSize;
  const color = annotation?.color ?? style.color;
  const at = annotation ? { x: annotation.rect.x, y: annotation.rect.y } : editing.at;
  const rect = textBoxRect(at, text || " ", fontSize, measureHelvetica);

  useLayoutEffect(() => {
    field.current?.focus({ preventScroll: true });
    field.current?.select();
  }, []);

  const close = () => useAnnotate.getState().setEditing(tabId, null);

  const save = async () => {
    if (done.current) return;
    const value = text.replace(/\s+$/, "");
    if (annotation) {
      if (value === annotation.contents) return close();
      done.current = true;
      const result = value
        ? await changeAnnotation(docId, editing.page, annotation.id, {
            contents: value,
            rect: textBoxRect(at, value, fontSize, measureHelvetica),
          })
        : await removeAnnotation(docId, editing.page, annotation.id, tabId);
      done.current = false;
      if (result) close();
      else field.current?.focus();
      return;
    }
    if (!value) return close();
    done.current = true;
    const result = await addAnnotation(
      docId,
      editing.page,
      textBoxAnnotation(at, value, style, measureHelvetica, page),
      { tabId },
    );
    done.current = false;
    if (result) close();
    else field.current?.focus();
  };

  return (
    <textarea
      ref={field}
      className={styles.textBox}
      aria-label={annotation ? "Edit text box" : "New text box"}
      value={text}
      wrap="off"
      spellCheck
      style={{
        ...rectStyle({ ...rect, width: rect.width + fontSize, height: rect.height + fontSize * 0.2 }),
        fontSize: pagePx(fontSize),
        lineHeight: 1.2,
        paddingLeft: pagePx(2),
        paddingTop: pagePx(fontSize * 0.12),
        color: `rgb(${color.join(" ")})`,
      }}
      onChange={(event) => setText(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          done.current = true;
          close();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void save();
        }
      }}
      onBlur={() => void save()}
    />
  );
}
