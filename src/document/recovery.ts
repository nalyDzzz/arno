// SPDX-License-Identifier: GPL-3.0-or-later
// Recovery copies the engine kept of unsaved work (after a webview reload or
// an internal failure). The Start screen offers them: open one (it shows as
// "Recovered, save to keep"), then Save as over the original or elsewhere,
// or discard it after confirmation. Deletion is scoped by the engine.
import type { RecoveryFile } from "../lib/api/types";
import { create } from "zustand";
import { deleteRecoveryFile, listRecoveryFiles } from "../lib/api";
import { readValue, writeValue } from "../lib/api/persist";
import { isRecoveryPath, recoveredStem } from "../lib/api/recovery";
import { documentTitle, pathKey } from "../lib/paths";
import { useEdits } from "../stores/edits";
import { useRecents } from "../stores/recents";
import { activeTab, onDocumentLost, useTabs, type DocTab } from "../stores/tabs";
import { showToast } from "../stores/toasts";
import { onSavedAs } from "./save";

export interface RecoveryOffer extends RecoveryFile {
  title: string;
}

/** The engine names a copy after the original's stem, cut at 60 characters. */
function stemOf(path: string) {
  return [...documentTitle(path)].slice(0, 60).join("");
}

/**
 * Turns recovery copy paths into offers. Originals are matched by name
 * against documents that had unsaved changes, then recent files.
 */
export function recoveryOffers(
  files: RecoveryFile[],
  unsaved: string[],
  recent: string[],
  dismissed: readonly string[] = [],
): RecoveryOffer[] {
  const hidden = new Set(dismissed.map(pathKey));
  return files.filter(({ path }) => isRecoveryPath(path) && !hidden.has(pathKey(path))).map((file) => {
    const { path } = file;
    const stem = recoveredStem(path);
    const originalPath = file.originalPath ??
      unsaved.find((candidate) => stemOf(candidate) === stem) ??
      recent.find((candidate) => stemOf(candidate) === stem);
    return { ...file, title: originalPath ? documentTitle(originalPath) : stem || "Untitled", originalPath };
  });
}

interface RecoveryState {
  offers: RecoveryOffer[];
  /** Paths of documents with unsaved changes, kept on disk to name copies later. */
  unsaved: string[];
  /** Copies the user discarded or saved elsewhere: never offered again. */
  dismissed: string[];
  refresh(): Promise<RecoveryOffer[]>;
  open(offer: RecoveryOffer): void;
  discard(offer: RecoveryOffer): Promise<void>;
}

export const useRecovery = create<RecoveryState>()((set, get) => ({
  offers: [],
  unsaved: [],
  dismissed: [],
  async refresh() {
    const files = await listRecoveryFiles().catch((): RecoveryFile[] => []);
    const recent = useRecents.getState().files.map((file) => file.path);
    const offers = recoveryOffers(files, get().unsaved, recent, get().dismissed);
    set({ offers });
    return offers;
  },
  open(offer) {
    useTabs.getState().openRecovered(
      { recoveryPath: offer.path, originalPath: offer.originalPath },
      offer.title,
    );
  },
  async discard(offer) {
    // Recto holds an open copy; let go of it first.
    const open = useTabs
      .getState()
      .tabs.find((tab): tab is DocTab => tab.kind === "doc" && pathKey(tab.path) === pathKey(offer.path));
    if (open && open.doc && useEdits.getState().docs[open.doc.docId]?.dirty) {
      showToast({ kind: "error", text: "Close the recovered document before discarding its copy." });
      return;
    }
    try {
      if (open) await useTabs.getState().closeTab(open.id, true);
      await deleteRecoveryFile(offer.path);
      dismissRecovery(offer.path);
    } catch {
      showToast({ kind: "error", text: "Recto couldn't delete this recovery copy." });
    }
  },
}));

/** Stops offering a recovery copy (discarded, or saved somewhere else). */
export function dismissRecovery(path: string) {
  const state = useRecovery.getState();
  if (state.dismissed.some((item) => pathKey(item) === pathKey(path))) return;
  const dismissed = [...state.dismissed, path].slice(-200);
  useRecovery.setState({
    dismissed,
    offers: state.offers.filter((offer) => pathKey(offer.path) !== pathKey(path)),
  });
  void writeValue("dismissedRecovery", dismissed).catch(() => {});
}

function unsavedPaths(): string[] {
  const docs = useEdits.getState().docs;
  return useTabs
    .getState()
    .tabs.filter(
      (tab): tab is DocTab =>
        tab.kind === "doc" && !tab.recovered && Boolean(tab.doc && docs[tab.doc.docId]?.dirty),
    )
    .map((tab) => tab.path);
}

/**
 * Startup and lifetime wiring: load the remembered unsaved paths, list the
 * copies, keep the list current, and point to it when new copies appear.
 */
export function startRecovery(): () => void {
  let stopped = false;
  let lastWritten = "";
  const remember = () => {
    const current = unsavedPaths();
    // Keep older entries: a copy from an earlier session still needs its name.
    const merged = [...new Set([...current, ...useRecovery.getState().unsaved])].slice(0, 50);
    const text = JSON.stringify(current);
    if (text === lastWritten) return;
    lastWritten = text;
    useRecovery.setState({ unsaved: merged });
    void writeValue("unsavedDocuments", merged).catch(() => {});
  };

  const announce = (offers: RecoveryOffer[]) => {
    if (stopped || offers.length === 0) return;
    if (activeTab(useTabs.getState())?.kind === "start") return;
    showToast({
      kind: "info",
      key: "recovery",
      text:
        offers.length === 1
          ? `Recto kept unsaved changes to ${offers[0]!.title}.`
          : `Recto kept unsaved changes to ${offers.length} documents.`,
      action: { label: "Review", run: () => useTabs.getState().newStartTab() },
    });
  };

  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  void Promise.all([
    readValue<unknown>("unsavedDocuments").catch(() => undefined),
    readValue<unknown>("dismissedRecovery").catch(() => undefined),
  ])
    .then(([unsaved, dismissed]) => {
      if (stopped) return;
      useRecovery.setState({ unsaved: strings(unsaved), dismissed: strings(dismissed) });
      return useRecovery.getState().refresh();
    })
    .then((offers) => {
      // After a reload the session reopens the originals: say where the changes went.
      if (offers) window.setTimeout(() => announce(offers), 1500);
    });

  const stopEdits = useEdits.subscribe(remember);
  // A document lost after an internal failure: the engine kept a copy if it was dirty.
  const stopLost = onDocumentLost((tab, docId) => {
    const dirty = useEdits.getState().docs[docId]?.dirty;
    if (!dirty) return;
    window.setTimeout(() => void useRecovery.getState().refresh().then((offers) => {
      const offer = offers.find((item) => item.originalPath && pathKey(item.originalPath) === pathKey(tab.path));
      if (!offer) return;
      showToast({
        kind: "error",
        key: "recovery",
        text: `Recto had to reopen ${tab.title}. Your unsaved changes are in a recovered copy.`,
        action: { label: "Open copy", run: () => useRecovery.getState().open(offer) },
      });
    }), 500);
  });
  // Saving a recovered copy somewhere keeps it; stop offering the copy.
  const stopSaved = onSavedAs((_tab, previousPath) => {
    if (isRecoveryPath(previousPath)) dismissRecovery(previousPath);
  });
  return () => {
    stopped = true;
    stopEdits();
    stopLost();
    stopSaved();
  };
}
