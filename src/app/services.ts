// SPDX-License-Identifier: GPL-3.0-or-later
// App-wide wiring that is not a component: keyboard dispatch, persistence,
// theme, window title, launch paths, file drops and the recent-files list.
import { defaultCommentAuthor, renderPage } from "../lib/api";
import type { DocumentInfo } from "../lib/api/types";
import { onOpenPaths, takeLaunchPaths } from "../lib/api/launch";
import { readValue, writeValue } from "../lib/api/persist";
import { onFileDrop, setWindowTheme, setWindowTitle } from "../lib/api/window";
import { isPdfPath } from "../lib/paths";
import { findRecent, useRecents } from "../stores/recents";
import { settingsSnapshot, useSettings, type Theme } from "../stores/settings";
import {
  activeTab,
  onDocumentLost,
  onDocumentOpened,
  onTabClosed,
  useTabs,
  type DocTab,
} from "../stores/tabs";
import { useViews } from "../stores/views";
import { useEdits } from "../stores/edits";
import { forgetDocument, generationFor } from "../viewer/engine";
import { forgetHistory } from "../viewer/history";
import { forgetFind } from "../find/findSession";
import { suppressSystemContextMenu } from "../components/ContextMenu";
import { forgetCommentFilter } from "../sidebar/Comments";
import { forgetOutline } from "../sidebar/Outline";
import { isCancelled } from "../viewer/renderQueue";
import { runCommand } from "./commands";
import { listenForWindowClose } from "../document/closing";
import { startRecovery } from "../document/recovery";
import { reportEngineDown } from "./documentErrors";
import { describeFocus, dispatchKey } from "./keyboard";
import { useUi } from "./ui";
import { annotateSnapshot, useAnnotate } from "../annotate/store";
import { followPageLists } from "../document/followPages";
import { forgetMirror } from "../document/historyMirror";
import { forgetPageListVersion } from "../document/pageListEvents";
import { persistedSignatures, useSignatures } from "../signature/library";
import { organizeSnapshot, useOrganize } from "../organize/store";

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

/**
 * The mouse's back and forward buttons walk the active tab's jump history;
 * the right button opens Recto's menus only.
 */
function mouseButtons(): Cleanup {
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 3 && event.button !== 4) return;
    event.preventDefault();
    runCommand(event.button === 3 ? "historyBack" : "historyForward");
  };
  // Keep WebView2 from treating them as page navigation.
  const swallow = (event: MouseEvent) => {
    if (event.button === 3 || event.button === 4) event.preventDefault();
  };
  window.addEventListener("mouseup", onMouseUp);
  window.addEventListener("mousedown", swallow);
  window.addEventListener("auxclick", swallow);
  // Recto's own context menus replace WebView2's (DESIGN.md 2.11).
  window.addEventListener("contextmenu", suppressSystemContextMenu);
  return () => {
    window.removeEventListener("mouseup", onMouseUp);
    window.removeEventListener("mousedown", swallow);
    window.removeEventListener("auxclick", swallow);
    window.removeEventListener("contextmenu", suppressSystemContextMenu);
  };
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
  const [settings, recents, annotate, signatures, organize] = await Promise.all([
    readValue<unknown>("settings").catch(() => undefined),
    readValue<unknown>("recents").catch(() => undefined),
    readValue<unknown>("annotate").catch(() => undefined),
    readValue<unknown>("signatures").catch(() => undefined),
    readValue<unknown>("organize").catch(() => undefined),
  ]);
  if (settings !== undefined) useSettings.getState().hydrate(settings);
  if (useSettings.getState().commentAuthor === undefined) {
    const name = await defaultCommentAuthor().catch(() => "");
    if (useSettings.getState().commentAuthor === undefined) useSettings.getState().setCommentAuthor(name);
  }
  if (recents !== undefined) useRecents.getState().hydrate(recents);
  if (annotate !== undefined) useAnnotate.getState().hydrate(annotate);
  if (signatures !== undefined) useSignatures.getState().hydrate(signatures);
  if (organize !== undefined) useOrganize.getState().hydrate(organize);

  // Subscribe only after hydrating, so defaults never overwrite saved values.
  const saveSettings = debounce(
    () => void writeValue("settings", settingsSnapshot(useSettings.getState())).catch(() => {}),
    300,
  );
  const saveRecents = debounce(
    () => void writeValue("recents", useRecents.getState().files).catch(() => {}),
    500,
  );
  // Tool styles (the highlighter's last color) and saved signatures.
  const saveAnnotate = debounce(
    () => void writeValue("annotate", annotateSnapshot(useAnnotate.getState())).catch(() => {}),
    500,
  );
  const saveSignatures = debounce(
    () => void writeValue("signatures", persistedSignatures(useSignatures.getState().items)).catch(() => {}),
    300,
  );
  // The Organize thumbnail size.
  const saveOrganize = debounce(
    () => void writeValue("organize", organizeSnapshot(useOrganize.getState())).catch(() => {}),
    500,
  );
  const stopSettings = useSettings.subscribe(saveSettings);
  const stopOrganize = useOrganize.subscribe((state, previous) => {
    if (state.size !== previous.size) saveOrganize();
  });
  const stopRecents = useRecents.subscribe((state, previous) => {
    if (state.files !== previous.files) saveRecents();
  });
  const stopAnnotate = useAnnotate.subscribe((state, previous) => {
    if (state.styles !== previous.styles || state.signatureId !== previous.signatureId) saveAnnotate();
  });
  const stopSignatures = useSignatures.subscribe((state, previous) => {
    if (state.items !== previous.items) saveSignatures();
  });
  const flush = () => {
    saveSettings.flush();
    saveRecents.flush();
    saveAnnotate.flush();
    saveSignatures.flush();
    saveOrganize.flush();
  };
  window.addEventListener("beforeunload", flush);
  return () => {
    stopSettings();
    stopRecents();
    stopAnnotate();
    stopSignatures();
    stopOrganize();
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

/** The window title: the active document, with a dot while it has unsaved changes. */
export function windowTitleFor(tab: ReturnType<typeof activeTab>, dirty: boolean) {
  if (tab?.kind !== "doc") return "Recto";
  return `${dirty || tab.recovered ? "● " : ""}${tab.title} – Recto`;
}

function windowTitle(): Cleanup {
  let last = "";
  const update = () => {
    const tab = activeTab(useTabs.getState());
    const docId = tab?.kind === "doc" ? tab.doc?.docId : undefined;
    const title = windowTitleFor(tab, Boolean(docId && useEdits.getState().docs[docId]?.dirty));
    if (title === last) return;
    last = title;
    document.title = title;
    void setWindowTitle(title).catch(() => {});
  };
  update();
  const stopTabs = useTabs.subscribe(update);
  const stopEdits = useEdits.subscribe(update);
  return () => {
    stopTabs();
    stopEdits();
  };
}

function launchPaths(): Cleanup {
  let stopped = false;
  const open = (paths: string[]) => {
    const pdfs = paths.filter(Boolean);
    if (pdfs.length && !stopped) useTabs.getState().openPaths(pdfs);
  };
  // ARCHITECTURE: listen for forwarded launches first. Rust queues second
  // launches with the startup paths until the first takeLaunchPaths call,
  // and emits them as events after it, so taking first could miss one.
  const unlisten = onOpenPaths(open).catch((error: unknown) => {
    console.warn("Could not listen for forwarded launches", error);
    return undefined;
  });
  void unlisten
    .then(() => (stopped ? [] : takeLaunchPaths()))
    .then(open)
    .catch((error: unknown) => console.warn("Could not read launch paths", error));
  return () => {
    stopped = true;
    void unlisten.then((stop) => stop?.());
  };
}

const SESSION_KEY = "recto.session";

/**
 * The engine closes every document when the web view loads, so a reload
 * (development, or WebView2 recovering from a crashed renderer) would leave
 * nothing open. Session storage survives reloads but not restarts: reopen
 * what was open, each at its last page from the recent list.
 */
function session(): Cleanup {
  type Saved = {
    paths: string[];
    active?: string;
    /** Tabs showing a recovery copy, so they reopen marked as one. */
    recovered?: { path: string; originalPath?: string; title: string }[];
  };
  let saved: Saved | undefined;
  try {
    const text = window.sessionStorage.getItem(SESSION_KEY);
    saved = text ? (JSON.parse(text) as Saved) : undefined;
  } catch {
    saved = undefined;
  }
  if (saved && Array.isArray(saved.paths) && saved.paths.length) {
    const recovered = Array.isArray(saved.recovered) ? saved.recovered : [];
    const isRecovered = (path: string) => recovered.some((item) => item.path === path);
    const paths = saved.paths.filter((path) => typeof path === "string" && !isRecovered(path));
    useTabs.getState().openPaths(paths);
    for (const item of recovered) {
      if (typeof item?.path !== "string") continue;
      useTabs
        .getState()
        .openRecovered({ recoveryPath: item.path, originalPath: item.originalPath }, String(item.title ?? ""));
    }
    const active = useTabs
      .getState()
      .tabs.find((tab) => tab.kind === "doc" && tab.path === saved.active);
    if (active) useTabs.getState().activate(active.id);
  }
  const write = () => {
    const state = useTabs.getState();
    const docs = state.tabs.filter((tab): tab is DocTab => tab.kind === "doc");
    const active = activeTab(state);
    try {
      window.sessionStorage.setItem(
        SESSION_KEY,
        JSON.stringify({
          paths: docs.map((tab) => tab.path),
          active: active?.kind === "doc" ? active.path : undefined,
          recovered: docs
            .filter((tab) => tab.recovered)
            .map((tab) => ({ path: tab.path, originalPath: tab.recovered!.originalPath, title: tab.title })),
        } satisfies Saved),
      );
    } catch {
      // Storage is a convenience; nothing depends on it.
    }
  };
  write();
  return useTabs.subscribe((state, previous) => {
    if (state.tabs !== previous.tabs || state.activeId !== previous.activeId) write();
  });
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
    useEdits.getState().open(doc.docId, doc.dirty, doc.removedContentRecoverable);
    const recents = useRecents.getState();
    // A tab that reopened its lost document keeps its view as it was.
    if (!useViews.getState().views[tab.id]) {
      const saved = findRecent(recents.files, doc.path);
      useViews.getState().init(tab.id, {
        page: Math.min(Math.max(0, saved?.lastPage ?? 0), Math.max(0, doc.pageCount - 1)),
        ...(saved?.zoom !== undefined ? { zoom: saved.zoom } : {}),
        ...(saved?.fit !== undefined ? { fit: saved.fit } : {}),
        ...(saved?.rotation !== undefined ? { rotation: saved.rotation } : {}),
      });
      window.setTimeout(() => void captureThumbnail(doc), 1500);
    }
    recents.recordOpen(doc.path, doc.pageCount);
  });
  const forgetDoc = (docId: string) => {
    forgetDocument(docId);
    forgetMirror(docId);
    forgetPageListVersion(docId);
    useEdits.getState().forget(docId);
  };
  const stopLost = onDocumentLost((_tab, docId) => forgetDoc(docId));
  const stopFollow = followPageLists();
  const stopClosed = onTabClosed((tab) => {
    useViews.getState().remove(tab.id);
    useAnnotate.getState().forgetTab(tab.id);
    useOrganize.getState().forgetTab(tab.id);
    forgetHistory(tab.id);
    forgetFind(tab.id);
    forgetOutline(tab.id);
    forgetCommentFilter(tab.id);
    if (tab.kind === "doc" && tab.doc) forgetDoc(tab.doc.docId);
  });
  // A file that could not be found is marked missing in the recent list.
  const stopMissing = useTabs.subscribe((state, previous) => {
    if (state.tabs === previous.tabs) return;
    for (const tab of state.tabs) {
      if (tab.kind !== "doc" || tab.status !== "error") continue;
      if (tab.error?.code === "fileNotFound") useRecents.getState().setMissing(tab.path, true);
      if (tab.error?.code === "engineUnavailable") reportEngineDown();
    }
  });
  return () => {
    stopOpened();
    stopClosed();
    stopLost();
    stopMissing();
    stopFollow();
  };
}

/** Starts everything once; returns a function that stops it (tests, HMR). */
export function startServices(): Cleanup {
  const cleanups: Cleanup[] = [
    keyboard(),
    mouseButtons(),
    theme(),
    windowTitle(),
    documents(),
    fileDrops(),
    listenForWindowClose(),
  ];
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
      cleanups.push(session(), launchPaths(), startRecovery());
    });
  return () => {
    stopped = true;
    stopPersistence?.();
    cleanups.forEach((cleanup) => cleanup());
  };
}
