// SPDX-License-Identifier: GPL-3.0-or-later
// What the UI does with engine errors that are not about one request:
// a page that cannot load, a document the engine no longer has, and an
// engine that has stopped. Render, text, link, outline and search failures
// all come through here.
import { asAppError } from "../lib/api";
import type { AppError } from "../lib/api/types";
import { useTabs } from "../stores/tabs";
import { showToast } from "../stores/toasts";
import { useBrokenPages } from "../viewer/brokenPages";
import { useUi } from "./ui";

export function reportEngineDown() {
  if (useUi.getState().engineDown) return;
  useUi.getState().setEngineDown();
  showToast({ kind: "error", key: "engine", text: "Recto's PDF engine stopped. Restart Recto to keep reading." });
}

/**
 * Handles the document-level meaning of an error. Returns true when it was
 * one (so callers need not show their own message), false for ordinary
 * request errors such as cancellations.
 */
export function handleDocumentError(docId: string, error: unknown, pageIndex?: number): boolean {
  const { code }: AppError = asAppError(error);
  switch (code) {
    case "brokenPage":
      if (pageIndex !== undefined) useBrokenPages.getState().mark(docId, pageIndex);
      return true;
    case "docNotFound":
      useTabs.getState().recoverDocument(docId);
      return true;
    case "engineUnavailable":
      reportEngineDown();
      return true;
    default:
      return false;
  }
}
