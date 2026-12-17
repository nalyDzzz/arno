// SPDX-License-Identifier: GPL-3.0-or-later
// Closing tabs and the window with unsaved work: the prompt's state, and the
// real dependencies for closeFlow.ts.
import { create } from "zustand";
import { asAppError, confirmWindowClose, deleteRecoveryFile, onCloseRequested } from "../lib/api";
import { closeWindow } from "../lib/api/window";
import { useEdits } from "../stores/edits";
import { useTabs, type DocTab } from "../stores/tabs";
import { showToast } from "../stores/toasts";
import {
  closeTabsFlow,
  windowCloseFlow,
  type PromptChoice,
  type PromptDoc,
  type PromptKind,
  type WindowCloseDeps,
} from "./closeFlow";
import { editErrorText } from "./errorText";
import { dismissRecovery } from "./recovery";
import { saveTab } from "./save";

export interface ClosePrompt {
  docs: PromptDoc[];
  kind: PromptKind;
  answer(choice: PromptChoice): void;
}

export const useClosePrompt = create<{ prompt: ClosePrompt | null }>()(() => ({ prompt: null }));

/** Shows the prompt and waits for the answer. A newer prompt cancels an older one. */
function ask(docs: PromptDoc[], kind: PromptKind): Promise<PromptChoice> {
  useClosePrompt.getState().prompt?.answer("cancel");
  return new Promise((resolve) => {
    const prompt: ClosePrompt = {
      docs,
      kind,
      answer: (choice) => {
        if (useClosePrompt.getState().prompt === prompt) useClosePrompt.setState({ prompt: null });
        resolve(choice);
      },
    };
    useClosePrompt.setState({ prompt });
  });
}

function docTabs(): DocTab[] {
  return useTabs.getState().tabs.filter((tab): tab is DocTab => tab.kind === "doc");
}

function describe(tab: DocTab): PromptDoc {
  return { tabId: tab.id, title: tab.title, recovered: Boolean(tab.recovered) };
}

export function needsDecision(tab: DocTab): boolean {
  if (tab.recovered && tab.status === "ready") return true;
  const docId = tab.doc?.docId;
  return Boolean(docId && useEdits.getState().docs[docId]?.dirty);
}

const deps: WindowCloseDeps = {
  needsDecision: (tabIds) =>
    docTabs()
      .filter((tab) => tabIds.includes(tab.id) && needsDecision(tab))
      .map(describe),
  tabsFor: (docIds) =>
    docTabs()
      .filter((tab) => tab.doc && docIds.includes(tab.doc.docId))
      .map(describe),
  prompt: ask,
  save: (tabId) => saveTab(tabId),
  async closeTab(tabId, discard) {
    const tab = docTabs().find((item) => item.id === tabId);
    await useTabs.getState().closeTab(tabId, discard);
    if (discard && tab?.recovered) {
      await deleteRecoveryFile(tab.recovered.recoveryPath);
      dismissRecovery(tab.recovered.recoveryPath);
    }
  },
  confirm: (requestId) => confirmWindowClose(requestId),
  requestClose: () => closeWindow(),
};

/** Closes tabs the way the user asked: unsaved work gets one prompt first. */
export function requestCloseTabs(tabIds: string[]) {
  void closeTabsFlow(tabIds, deps).catch((error: unknown) =>
    showToast({ kind: "error", text: editErrorText(asAppError(error)) }),
  );
}

export function requestCloseTab(tabId: string) {
  requestCloseTabs([tabId]);
}

/** Answers the engine's close-requested event (ARCHITECTURE: close guard). */
export function listenForWindowClose(): () => void {
  const unlisten = onCloseRequested((request) => {
    void windowCloseFlow(request, deps).catch((error: unknown) =>
      showToast({ kind: "error", text: editErrorText(asAppError(error)) }),
    );
  }).catch((error: unknown) => {
    console.warn("Could not listen for window close", error);
    return undefined;
  });
  return () => void unlisten.then((stop) => stop?.());
}
