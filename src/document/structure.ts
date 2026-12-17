// SPDX-License-Identifier: GPL-3.0-or-later
// Applies an engine EditResult whose page list may have changed (organize
// edits, undo and redo of them, inserting pages from a file). In order:
// cached bitmaps move to their page's new index, the structural window
// closes, everything keyed by page index follows its page (listeners of
// pageListEvents.ts), the edit state is applied, and finally the tab shows
// the new page list.
import type { EditResult } from "../lib/api/types";
import { applyEditResult, useEdits } from "../stores/edits";
import { showToast } from "../stores/toasts";
import { useTabs } from "../stores/tabs";
import { mainPrefix, pageCache, thumbCache, thumbPrefix } from "../viewer/engine";
import { remapBitmaps } from "../viewer/remap";
import { bumpStructuralEpoch } from "../viewer/structuralWindow";
import { ROTATE_LABEL, mirrorFor, type StepHint } from "./historyMirror";
import { bumpPageListVersion, emitPageListChange } from "./pageListEvents";
import { diffPageLists, isIdentity, movedIndices, withIds, type PageListChange } from "./pageList";

export type StepKind = "edit" | "undo" | "redo";

export interface OutcomeOptions {
  /** A new edit, or an undo or redo of one. */
  step?: StepKind;
  /** What a new edit did, for undo and redo later (rotations). */
  hint?: StepHint;
  /** Closes the structural window opened when the edit was sent. */
  closeWindow?: () => void;
  /** False when a long job committed the change (pageListEvents.ts). */
  reliable?: boolean;
}

function docPages(docId: string) {
  for (const tab of useTabs.getState().tabs) {
    if (tab.kind === "doc" && tab.doc?.docId === docId) return withIds(tab.doc.pages);
  }
  return undefined;
}

/** Clockwise degrees in 0..359. */
function normalize(degrees: number) {
  return ((degrees % 360) + 360) % 360;
}

/**
 * Which pages turned, per the history mirror. Every edit that made a
 * history step is recorded, so undo and redo find what they reversed. An
 * unknown rotation marks every page as changed in an unknown way.
 */
export function turnedPages(
  step: StepKind,
  hint: StepHint | undefined,
  result: Pick<EditResult, "undoLabel" | "redoLabel">,
  ids: () => string[],
): Map<string, number | undefined> {
  const label = step === "undo" ? result.redoLabel : step === "redo" ? result.undoLabel : undefined;
  if (hint?.kind === "rotate") {
    const degrees = normalize(step === "undo" ? -hint.degrees : hint.degrees);
    return new Map(hint.ids.map((id) => [id, degrees]));
  }
  if (step !== "edit" && !hint && label === ROTATE_LABEL) {
    return new Map(ids().map((id) => [id, undefined]));
  }
  return new Map();
}

/** Plain-words toasts for what an edit removed or refused to copy. */
export function editWarnings(result: Pick<EditResult, "removedDestinations" | "strippedJavaScript">) {
  const warnings: string[] = [];
  const links = result.removedDestinations;
  if (links > 0) {
    warnings.push(
      links === 1
        ? "1 link or bookmark pointed to a removed page, so it no longer goes anywhere."
        : `${links} links and bookmarks pointed to removed pages, so they no longer go anywhere.`,
    );
  }
  const scripts = result.strippedJavaScript;
  if (scripts > 0) {
    warnings.push(
      scripts === 1
        ? "Recto left out 1 script from the added pages. Scripts from other files are never copied."
        : `Recto left out ${scripts} scripts from the added pages. Scripts from other files are never copied.`,
    );
  }
  return warnings;
}

/**
 * Applies a result: the edit state, and when it carries a new page list,
 * the page list with everything that follows it. Returns the change, or
 * null when the page list stayed as it was.
 */
export function applyEditOutcome(docId: string, result: EditResult, options: OutcomeOptions = {}) {
  const step = options.step ?? "edit";
  const mirror = mirrorFor(docId);
  // Only results that made a history step move the engine's stacks.
  const madeStep = result.changedPages.length > 0 || result.pages !== undefined;
  let hint: StepHint | undefined;
  if (madeStep) {
    if (step === "edit") mirror.edit((hint = options.hint ?? { kind: "other" }));
    else if (step === "undo") hint = mirror.undone(result.redoLabel);
    else hint = mirror.redone(result.undoLabel);
  }
  editWarnings(result).forEach((text, index) =>
    showToast({ kind: "info", key: `edit-warning-${docId}-${index}`, text }),
  );

  const before = docPages(docId);
  if (!result.pages || !before) {
    options.closeWindow?.();
    useEdits.getState().apply(docId, result);
    return null;
  }
  const changed = turnedPages(step, hint, result, () => result.pages!.map((page) => page.id));
  const change = diffPageLists(before, result.pages, changed);
  applyPageList(docId, result, change, options);
  return isIdentity(change) ? null : change;
}

function applyPageList(docId: string, result: EditResult, change: PageListChange, options: OutcomeOptions) {
  const reliable = options.reliable ?? true;
  const editsBefore = useEdits.getState().docs[docId];
  const editsAfter = applyEditResult(editsBefore, result);
  const revisions = {
    before: (index: number) => editsBefore?.revisions[index] ?? 0,
    after: (index: number) => editsAfter.revisions[index] ?? 0,
  };
  for (const [cache, prefix] of [
    [pageCache, mainPrefix(docId)],
    [thumbCache, thumbPrefix(docId)],
  ] as const) {
    if (reliable) remapBitmaps(cache, prefix, change, revisions);
    else cache.deleteWhere((entry) => entry.group.startsWith(`${prefix}/`));
  }
  if (options.closeWindow) options.closeWindow();
  else bumpStructuralEpoch(docId);
  emitPageListChange({ docId, change, reliable });
  useEdits.getState().apply(docId, result, reliable ? movedIndices(change) : undefined);
  useTabs.getState().setPages(docId, change.after.slice());
  bumpPageListVersion(docId);
}
