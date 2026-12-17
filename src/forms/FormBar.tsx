// SPDX-License-Identifier: GPL-3.0-or-later
// The form line under the toolbar in Read mode: says the document has
// fields to fill, with Highlight fields, Reset form and Flatten form. An XFA
// form gets the engine's explanation instead. Dismissed per tab.
import { useEffect, useState } from "react";
import { useUi } from "../app/ui";
import { Button } from "../components/controls";
import { Dialog } from "../components/Dialog";
import { NoticeLine } from "../document/DocumentNotices";
import { editErrorText } from "../document/errorText";
import { pageEdits, useDocFacts } from "../document/pageEdits";
import type { DocumentInfo, FormField } from "../lib/api/types";
import { onPagesChanged } from "../stores/edits";
import { useSettings } from "../stores/settings";
import type { DocTab } from "../stores/tabs";
import type { ViewState } from "../stores/views";
import { flattenFields, resetFields } from "./actions";
import { isFillable } from "./fields";
import styles from "./Forms.module.css";

const dismissed = new Set<string>();

/** Pages read to find out whether the form has a field to fill. */
const SCAN_PAGES = 50;

/**
 * Whether one of the first pages has a field to fill. Follows edits: a
 * flattened page loses its fields (a mounted page refreshes in the cache,
 * an unmounted one is read again).
 */
function useFillable(doc: DocumentInfo) {
  const [found, setFound] = useState<{ docId: string; fillable: boolean }>();
  useEffect(() => {
    if (!doc.hasForm) return;
    let live = true;
    const source = pageEdits({ docId: doc.docId, hasForm: doc.hasForm }).fields;
    const pages = Math.min(doc.pageCount, SCAN_PAGES);
    const known = new Map<number, boolean>();
    let scanned = false;
    const publish = () => {
      if (live && scanned) setFound({ docId: doc.docId, fillable: [...known.values()].some(Boolean) });
    };
    const note = (page: number, fields: readonly FormField[] | null | undefined) => {
      if (fields) known.set(page, fields.some(isFillable));
    };
    const read = (page: number) => source.load(page).then((fields) => note(page, fields), () => undefined);
    const stopSource = source.subscribe(() => {
      for (let page = 0; page < pages; page++) note(page, source.get(page));
      publish();
    });
    const stopEdits = onPagesChanged((docId, changed) => {
      if (docId !== doc.docId) return;
      for (const page of changed) {
        if (page < pages && !source.has(page)) void read(page).then(publish);
      }
    });
    void (async () => {
      for (let page = 0; page < pages && live; page++) {
        await read(page);
        if (known.get(page)) break;
      }
      scanned = true;
      publish();
    })();
    return () => {
      live = false;
      stopSource();
      stopEdits();
    };
  }, [doc.docId, doc.hasForm, doc.pageCount]);
  return found?.docId === doc.docId && found.fillable;
}

export function formFlattenBlocked(doc: Pick<DocumentInfo, "permissions" | "needsRepair">) {
  if (doc.needsRepair) return "Recto opened this file in view-only mode, so it can't flatten the form.";
  if (!doc.permissions.modify) return "The document's permissions don't allow flattening its form.";
  return null;
}

export function FormBar({ tab, doc, view }: { tab: DocTab; doc: DocumentInfo; view: ViewState }) {
  const xfa = useDocFacts((state) => state.xfa[doc.docId] ?? false);
  const fillable = useFillable(doc);
  const highlight = useSettings((state) => state.highlightFields);
  const setHighlight = useSettings((state) => state.setHighlightFields);
  const [hidden, setHidden] = useState(() => dismissed.has(tab.id));
  if (hidden || view.mode !== "read") return null;
  const dismiss = () => {
    dismissed.add(tab.id);
    setHidden(true);
  };

  if (xfa) {
    return (
      <NoticeLine tone="warning" label="Form" onDismiss={dismiss}>
        {editErrorText({ code: "unsupportedXfa", message: "" }, "fill")}
      </NoticeLine>
    );
  }
  if (!fillable || doc.needsRepair) return null;
  if (!doc.permissions.fillForms) {
    return (
      <NoticeLine tone="info" label="Form" onDismiss={dismiss}>
        {editErrorText({ code: "restricted", message: "" }, "fill")}
      </NoticeLine>
    );
  }
  const flattenBlocked = formFlattenBlocked(doc);
  return (
    <NoticeLine
      tone="info"
      label="Form"
      onDismiss={dismiss}
      actions={
        <>
          <Button variant="subtle" onClick={() => setHighlight(!highlight)}>
            {highlight ? "Hide field highlights" : "Highlight fields"}
          </Button>
          <Button variant="subtle" onClick={() => void resetFields(doc.docId)}>
            Reset form
          </Button>
          <Button
            variant="subtle"
            aria-disabled={flattenBlocked ? true : undefined}
            data-tip={flattenBlocked ?? undefined}
            onClick={() => {
              if (!flattenBlocked) useUi.getState().openDialog("flattenForm");
            }}
          >
            Flatten form…
          </Button>
        </>
      }
    >
      This document has fields you can fill in. Tab moves to the next field.
    </NoticeLine>
  );
}

/** Confirms flattening, and says what happens to signature fields (ARCHITECTURE "Object editing"). */
export function FlattenFormDialog({ doc, onClose }: { doc: DocumentInfo; onClose: () => void }) {
  const flatten = () => {
    onClose();
    void flattenFields(doc.docId);
  };
  return (
    <Dialog
      title="Flatten the form?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={flatten}>
            Flatten form
          </Button>
        </>
      }
    >
      <p className={styles.dialogText}>
        The fields' current values become part of the page, so they can't be filled or changed as a form any more.
      </p>
      <p className={styles.dialogText}>
        Signature fields are left as they are, signed or not. Recto doesn't flatten them.
      </p>
      <p className={styles.dialogText}>You can undo this with Ctrl+Z until you close the document.</p>
    </Dialog>
  );
}
