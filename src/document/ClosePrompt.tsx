// SPDX-License-Identifier: GPL-3.0-or-later
// "Save changes to …?" before a tab or the window closes (Save, Don't save,
// Cancel), and "Keep the recovered copy?" for a recovery copy.
import { useRef } from "react";
import { Button } from "../components/controls";
import { Dialog } from "../components/Dialog";
import type { PromptDoc, PromptKind } from "./closeFlow";
import { useClosePrompt } from "./closing";
import styles from "./document.module.css";

export function promptCopy(docs: PromptDoc[], kind: PromptKind) {
  const single = docs.length === 1 ? docs[0]! : undefined;
  if (single?.recovered) {
    return {
      title: `Keep the recovered copy of “${single.title}”?`,
      body: "It holds changes that weren't saved when Recto last closed this document. If you don't save it, the copy is deleted.",
      save: "Save as…",
      discard: "Delete copy",
    };
  }
  const closing = kind === "window" ? "Recto closes" : docs.length === 1 ? "the tab closes" : "the tabs close";
  if (single) {
    return {
      title: `Save changes to “${single.title}”?`,
      body: `Your changes will be lost if you don't save them before ${closing}.`,
      save: "Save",
      discard: "Don't save",
    };
  }
  return {
    title: `Save changes to ${docs.length} documents?`,
    body: `Your changes will be lost if you don't save them before ${closing}.`,
    save: "Save all",
    discard: "Don't save",
  };
}

export function ClosePromptDialog() {
  const prompt = useClosePrompt((state) => state.prompt);
  const saveButton = useRef<HTMLButtonElement>(null);
  if (!prompt) return null;
  const copy = promptCopy(prompt.docs, prompt.kind);
  return (
    <Dialog
      // Remount per prompt so focus starts on Save each time.
      key={prompt.docs.map((doc) => doc.tabId).join()}
      title={copy.title}
      initialFocus={saveButton}
      onClose={() => prompt.answer("cancel")}
      footer={
        <>
          <Button onClick={() => prompt.answer("cancel")}>Cancel</Button>
          <Button onClick={() => prompt.answer("discard")}>{copy.discard}</Button>
          <Button ref={saveButton} variant="primary" onClick={() => prompt.answer("save")}>
            {copy.save}
          </Button>
        </>
      }
    >
      <p className={styles.promptText}>{copy.body}</p>
      {prompt.docs.length > 1 && (
        <ul className={styles.promptList}>
          {prompt.docs.map((doc) => (
            <li key={doc.tabId}>
              {doc.title}
              {doc.recovered && <span className={styles.promptNote}> (recovered copy)</span>}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
