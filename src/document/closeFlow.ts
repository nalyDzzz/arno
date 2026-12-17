// SPDX-License-Identifier: GPL-3.0-or-later
// What happens when tabs or the window close with unsaved changes. The steps
// are plain async functions over injected dependencies, so tests can drive
// every branch; closing.ts supplies the real ones.
import type { AppError, CloseRequest } from "../lib/api/types";

export type PromptChoice = "save" | "discard" | "cancel";

export interface PromptDoc {
  tabId: string;
  title: string;
  /** A recovery copy: "save" means Save as, "discard" deletes the copy. */
  recovered?: boolean;
}

export type PromptKind = "tab" | "window";

export interface CloseDeps {
  /** Tabs among these that need a decision: unsaved changes or a recovery copy. */
  needsDecision(tabIds: string[]): PromptDoc[];
  prompt(docs: PromptDoc[], kind: PromptKind): Promise<PromptChoice>;
  /** Saves one tab; false when cancelled or failed (already reported). */
  save(tabId: string): Promise<boolean>;
  /** Closes a tab; `discard` drops unsaved changes (and a recovery copy). */
  closeTab(tabId: string, discard: boolean): Promise<void>;
}

/**
 * Closes tabs, asking once about all that hold unsaved work. Returns true
 * when the tabs closed. If any save fails or is cancelled, nothing closes.
 */
export async function closeTabsFlow(tabIds: string[], deps: CloseDeps): Promise<boolean> {
  const pending = deps.needsDecision(tabIds);
  let choice: PromptChoice = "discard";
  if (pending.length > 0) {
    choice = await deps.prompt(pending, "tab");
    if (choice === "cancel") return false;
    if (choice === "save") {
      for (const doc of pending) {
        if (!(await deps.save(doc.tabId))) return false;
      }
    }
  }
  const discard = new Set(choice === "discard" ? pending.map((doc) => doc.tabId) : []);
  for (const tabId of tabIds) await deps.closeTab(tabId, discard.has(tabId));
  return true;
}

export interface WindowCloseDeps extends CloseDeps {
  /** The tabs that show these engine documents. */
  tabsFor(docIds: string[]): PromptDoc[];
  /** Tells the engine the user decided; it closes the window. */
  confirm(requestId: string): Promise<void>;
  /** Asks the engine to close the window again (it prompts afresh if still needed). */
  requestClose(): Promise<void>;
}

export type WindowCloseOutcome = "closed" | "cancelled" | "failed" | "retried";

/**
 * The engine stopped the window from closing because `request.docIds` have
 * unsaved changes. Ask once for all of them. A confirm the engine refuses
 * (`unsavedChanges`: something changed after the prompt was shown) closes
 * nothing and asks the engine again, which prompts with the current state.
 */
export async function windowCloseFlow(
  request: CloseRequest,
  deps: WindowCloseDeps,
): Promise<WindowCloseOutcome> {
  const docs = deps.tabsFor(request.docIds);
  const choice = docs.length > 0 ? await deps.prompt(docs, "window") : "discard";
  if (choice === "cancel") return "cancelled";
  if (choice === "save") {
    for (const doc of docs) {
      if (!(await deps.save(doc.tabId))) return "failed";
    }
  }
  try {
    await deps.confirm(request.requestId);
    return "closed";
  } catch (error) {
    if ((error as AppError | undefined)?.code === "unsavedChanges") {
      await deps.requestClose();
      return "retried";
    }
    throw error;
  }
}
