// SPDX-License-Identifier: GPL-3.0-or-later
// A note's text, or the comment on any other annotation, in a flyout next to
// it. New notes are created when saved, so cancelling leaves nothing behind.
import { useRef, useState } from "react";
import { Button } from "../components/controls";
import { Popover } from "../components/Popover";
import type { Annotation, DocumentInfo, EditResult } from "../lib/api/types";
import { changeAnnotation, removeAnnotation } from "./actions";
import { formatPdfDate } from "./dates";
import { useAnnotate, type Editing } from "./store";
import { annotationKind } from "./tools";
import styles from "./Annotate.module.css";

export function NoteEditor({
  tabId,
  doc,
  editing,
  anchor,
  annotation,
  onCreate,
}: {
  tabId: string;
  doc: Pick<DocumentInfo, "docId" | "permissions" | "needsRepair">;
  editing: Editing;
  anchor: () => DOMRect | null;
  annotation?: Annotation;
  onCreate: (contents: string) => Promise<EditResult | null>;
}) {
  const docId = doc.docId;
  const [text, setText] = useState(annotation?.contents ?? "");
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const canEdit = doc.permissions.annotate && !doc.needsRepair && (!annotation || annotation.editable.contents);
  const lock = annotation?.lockedReason;
  const isNote = !annotation || annotation.subtype === "Text";
  const title = annotation ? annotationKind(annotation) : "New note";
  const close = () => useAnnotate.getState().setEditing(tabId, null);

  const save = async () => {
    if (busy) return;
    if (!canEdit) return close();
    const value = text.replace(/\s+$/, "");
    if (annotation && value === annotation.contents) return close();
    setBusy(true);
    const result = annotation
      ? await changeAnnotation(docId, editing.page, annotation.id, { contents: value })
      : await onCreate(value);
    setBusy(false);
    if (result) close();
    else field.current?.focus();
  };

  const remove = async () => {
    if (!annotation) return close();
    setBusy(true);
    const result = await removeAnnotation(docId, editing.page, annotation.id, tabId);
    setBusy(false);
    if (result) close();
  };

  return (
    <Popover
      anchor={anchor}
      label={annotation ? `${title} comment` : "New note"}
      className={styles.noteEditor}
      onClose={(reason) => (reason === "escape" ? close() : void save())}
    >
      <div className={styles.popoverHeader}>
        <span className={styles.popoverTitle}>{title}</span>
        {annotation?.author && <span className={styles.meta}>{annotation.author}</span>}
        {annotation?.modified && <span className={styles.meta}>{formatPdfDate(annotation.modified)}</span>}
      </div>
      {lock && <p className={styles.lock}>{lock}</p>}
      <textarea
        ref={field}
        className={styles.noteText}
        aria-label={isNote ? "Note text" : "Comment"}
        placeholder={isNote ? "Write a note" : "Add a comment"}
        value={text}
        readOnly={!canEdit} title={!canEdit ? lock : undefined}
        rows={5}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            void save();
          }
        }}
      />
      <div className={styles.popoverFooter}>
        {annotation && canEdit && isNote && (
          <Button variant="subtle" className={styles.danger} disabled={busy} onClick={() => void remove()}>
            Delete note
          </Button>
        )}
        <span className={styles.footerSpacer} />
        {canEdit ? (
          <>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => void save()} data-tip={"Save  Ctrl+Enter"}>
              {annotation ? "Save" : "Add note"}
            </Button>
          </>
        ) : (
          <Button variant="primary" onClick={close}>
            Close
          </Button>
        )}
      </div>
    </Popover>
  );
}
