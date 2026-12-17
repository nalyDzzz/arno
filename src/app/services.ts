// SPDX-License-Identifier: GPL-3.0-or-later
// App-wide wiring that is not a component: keyboard dispatch, persistence,
// theme, window title, launch paths, file drops and the recent-files list.
import { renderPage } from "../lib/api";
import type { DocumentInfo } from "../lib/api/types";
import { onOpenPaths, takeLaunchPaths } from "../lib/api/launch";
import { readValue, writeValue } from "../lib/api/persist";
import { onFileDrop, setWindowTheme, setWindowTitle } from "../lib/api/window";
import { isPdfPath } from "../lib/paths";
import { findRecent, useRecents } from "../stores/recents";
import { settingsSnapshot, useSettings, type Theme } from "../stores/settings";
import { activeTab, onDocumentOpened, onTabClosed, useTabs } from "../stores/tabs";
import { useViews } from "../stores/views";
import { forgetDocument, generationFor } from "../viewer/engine";
import { isCancelled } from "../viewer/renderQueue";
import { runCommand } from "./commands";
import { describeFocus, dispatchKey } from "./keyboard";
import { useUi } from "./ui";

type Cleanup = () => void;

function debounce(fn: () => void, ms: number) {
  let timer: number | undefined;
  const run = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(fn, ms);
  };
  run.flush = () => {
    window.clearTimeout(timer);
    fn();
  };
  return run;
}

function keyboard(): Cleanup {
  const onKeyDown = (event: KeyboardEvent) => {
    // A lone Alt would reach the frameless window as SC_KEYMENU and put it in
    // Windows' keyboard menu mode, which stalls the web view until the next
    // key. Recto has no menu bar for Alt to open.
    if (event.key === "Alt") {
      event.preventDefault();
      return;
    }
    dispatchKey(event, describeFocus(document.activeElement), runCommand);
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === "Alt") event.preventDefault();
  };
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  return () => {
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
  };
}

async function persistence(): Promise<Cleanup> {
  const [settings, recents] = await Promise.all([
    readValue<unknown>("settings").catch(() => undefined),
    readValue<unknown>("recents").catch(() => undefined),
  ]);
  if (settings !== undefined) useSettings.getState().hydrate(settings);
  if (recents !== undefined) useRecents.getState().hydrate(recents);

  // Subscribe only after hydrating, so defaults never overwrite saved values.
  const saveSettings = debounce(
    () => void writeValue("settings", settingsSnapshot(useSettings.getState())).catch(() => {}),
    300,
  );
  const saveRecents = debounce(
    () => void writeValue("recents", useRecents.getState().files).catch(() => {}),
    500,
  );
  const stopSettings = useSettings.subscribe(saveSettings);
  const stopRecents = useRecents.subscribe((state, previous) => {
    if (state.files !== previous.files) saveRecents();
  });
  const flush = () => {
    saveSettings.flush();
    saveRecents.flush();
  };
  window.addEventListener("beforeunload", flush);
  return () => {
    stopSettings();
    stopRecents();
    window.removeEventListener("beforeunload", flush);
  };
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  void setWindowTheme(theme === "system" ? null : theme).catch(() => {});
}

function theme(): Cleanup {
  applyTheme(useSettings.getState().theme);
  return useSettings.subscribe((state, previous) => {
    if (state.theme !== previous.theme) applyTheme(state.theme);
  });
}

function windowTitle(): Cleanup {
  let last = "";
  const update = () => {
    const tab = activeTab(useTabs.getState());
    const title = tab?.kind === "doc" ? `${tab.title} – Recto` : "Recto";
    if (title === last) return;
    last = title;
    document.title = title;
    void setWindowTitle(title).catch(() => {});
  };
  update();
  return useTabs.subscribe(update);
}

function launchPaths(): Cleanup {
  let stopped = false;
  const open = (paths: string[]) => {
    const pdfs = paths.filter(Boolean);
    if (pdfs.length && !stopped) useTabs.getState().openPaths(pdfs);
  };
  void takeLaunchPaths()
    .then(open)
    .catch((error: unknown) => console.warn("Could not read launch paths", error));
  const unlisten = onOpenPaths(open).catch(() => undefined);
  return () => {
    stopped = true;
    void unlisten.then((stop) => stop?.());
  };
}

function fileDrops(): Cleanup {
  const unlisten = onFileDrop((event) => {
    const ui = useUi.getState();
    if (event.type === "leave") {
      ui.setDropCount(0);
      return;
    }
    const pdfs = event.paths.filter(isPdfPath);
    if (event.type === "enter") {
      ui.setDropCount(pdfs.length);
    } else {
      ui.setDropCount(0);
      if (pdfs.length) useTabs.getState().openPaths(pdfs);
    }
  }).catch(() => undefined);
  return () => void unlisten.then((stop) => stop?.());
}

const THUMB_WIDTH = 64;

/** Small first-page image for the recent list, rendered once per open. */
async function captureThumbnail(doc: DocumentInfo) {
  const page = doc.pages[0];
  if (!page) return;
  const scale = THUMB_WIDTH / page.width;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const bitmap = await renderPage({
        docId: doc.docId,
        pageIndex: 0,
        scale,
        generation: generationFor(doc.docId, "thumbs").current,
        view: "thumbs",
      });
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) return;
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      useRecents.getState().setThumb(doc.path, canvas.toDataURL("image/jpeg", 0.8));
      return;
    } catch (error) {
      if (!isCancelled(error)) return;
      // The main view moved on; try again once it has settled.
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
      const still = useTabs.getState().tabs.some(
        (tab) => tab.kind === "doc" && tab.doc?.docId === doc.docId,
      );
      if (!still) return;
    }
  }
}

function documents(): Cleanup {
  const stopOpened = onDocumentOpened((tab, doc) => {
    const recents = useRecents.getState();
    const saved = findRecent(recents.files, doc.path);
    useViews.getState().init(tab.id, {
      page: Math.min(Math.max(0, saved?.lastPage ?? 0), Math.max(0, doc.pageCount - 1)),
      ...(saved?.zoom !== undefined ? { zoom: saved.zoom } : {}),
      ...(saved?.fit !== undefined ? { fit: saved.fit } : {}),
      ...(saved?.rotation !== undefined ? { rotation: saved.rotation } : {}),
    });
    recents.recordOpen(doc.path, doc.pageCount);
    window.setTimeout(() => void captureThumbnail(doc), 1500);
  });
  const stopClosed = onTabClosed((tab) => {
    useViews.getState().remove(tab.id);
    if (tab.kind === "doc" && tab.doc) forgetDocument(tab.doc.docId);
  });
  // A file that could not be found is marked missing in the recent list.
  const stopMissing = useTabs.subscribe((state, previous) => {
    if (state.tabs === previous.tabs) return;
    for (const tab of state.tabs) {
      if (tab.kind === "doc" && tab.status === "error" && tab.error?.code === "fileNotFound") {
        useRecents.getState().setMissing(tab.path, true);
      }
    }
  });
  return () => {
    stopOpened();
    stopClosed();
    stopMissing();
  };
}

/** Starts everything once; returns a function that stops it (tests, HMR). */
export function startServices(): Cleanup {
  const cleanups: Cleanup[] = [keyboard(), theme(), windowTitle(), documents(), fileDrops()];
  let stopPersistence: Cleanup | undefined;
  let stopped = false;
  // Hydrate settings and recents before opening launch paths, so reopened
  // files get their last page and zoom.
  void persistence()
    .catch((error: unknown) => {
      console.warn("Could not load saved settings", error);
      return undefined;
    })
    .then((stop) => {
      if (stopped) {
        stop?.();
        return;
      }
      stopPersistence = stop;
      cleanups.push(launchPaths());
    });
  return () => {
    stopped = true;
    stopPersistence?.();
    cleanups.forEach((cleanup) => cleanup());
  };
}
