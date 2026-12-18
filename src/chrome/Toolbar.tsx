// SPDX-License-Identifier: GPL-3.0-or-later
// Document toolbar (DESIGN.md 2.3, 2.6): sidebar toggle, mode switch, Read
// tools on the left; page indicator, zoom, find and More on the right.
import {
  ArrowDown,
  ArrowUp,
  BookOpen,
  ChevronDown,
  Ellipsis,
  Hand,
  LayoutGrid,
  Minus,
  Moon,
  PanelLeft,
  PencilLine,
  Plus,
  RotateCw,
  Search,
  TextCursor,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button, Divider, IconButton, Segmented, cx, type SegmentItem } from "../components/controls";
import { undoText, useEdits } from "../stores/edits";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import type { DocumentInfo } from "../lib/api/types";
import { useSettings, type Theme } from "../stores/settings";
import { useViews, type Mode, type Tool, type ViewState } from "../stores/views";
import { controllerFor } from "../viewer/controllers";
import { ZOOM_PRESETS, formatZoom, parseZoomInput } from "../viewer/zoom";
import { runCommand } from "../app/commands";
import { dismissFind } from "../find/FindBar";
import { openFind, useFind } from "../find/findSession";
import { FOCUS_PAGE_INPUT } from "../app/events";
import { AnnotateToolbar, useAnnotateOverflow } from "../annotate/AnnotateToolbar";
import { setMode } from "../annotate/mode";
import { useUi } from "../app/ui";
import { resetFields } from "../forms/actions";
import { formFlattenBlocked } from "../forms/FormBar";
import { OrganizeStatus, OrganizeToolbar, useOrganizeOverflow } from "../organize/OrganizeToolbar";
import { organizeMenuItems } from "../organize/menu";
import controls from "../components/controls.module.css";
import { FIT_PRIORITY, useToolbarFit } from "./fit";
import { CollapsedContext, FitItem, useCollapsed } from "./FitItem";
import styles from "./Toolbar.module.css";

/** Finds the page a typed value means: a page label first, then a number. */
export function parsePageInput(text: string, doc: Pick<DocumentInfo, "pages" | "pageCount">) {
  const value = text.trim();
  if (!value) return null;
  const byLabel = doc.pages.findIndex((page) => page.label === value);
  if (byLabel >= 0) return byLabel;
  const lower = value.toLowerCase();
  const byLabelInsensitive = doc.pages.findIndex((page) => page.label?.toLowerCase() === lower);
  if (byLabelInsensitive >= 0) return byLabelInsensitive;
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  if (number < 1 || number > doc.pageCount) return null;
  return number - 1;
}

/** True when some page carries a label other than its plain number. */
export function hasPageLabels(doc: Pick<DocumentInfo, "pages">) {
  return doc.pages.some((info, index) => Boolean(info.label) && info.label !== String(index + 1));
}

/** Characters the page box must show: the longest label, or the page count. */
export function pageInputChars(doc: Pick<DocumentInfo, "pages" | "pageCount">, labels: boolean) {
  let longest = String(doc.pageCount).length;
  if (labels) for (const page of doc.pages) longest = Math.max(longest, page.label?.length ?? 0);
  return Math.min(longest, 18);
}

function PageIndicator({ tabId, doc, page }: { tabId: string; doc: DocumentInfo; page: number }) {
  const input = useRef<HTMLInputElement>(null);
  const hasLabels = useMemo(() => hasPageLabels(doc), [doc]);
  const display = (hasLabels ? doc.pages[page]?.label : undefined) ?? String(page + 1);
  // Wide enough for "Station 1" or "xxiv", not just digits (phase 1 review).
  const chars = useMemo(() => pageInputChars(doc, hasLabels), [doc, hasLabels]);
  // Typed text while editing; otherwise the input shows the current page.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? display;

  useEffect(() => {
    const focus = () => {
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener(FOCUS_PAGE_INPUT, focus);
    return () => window.removeEventListener(FOCUS_PAGE_INPUT, focus);
  }, []);

  const commit = () => {
    const target = parsePageInput(text, doc);
    setDraft(null);
    if (target === null) return;
    controllerFor(tabId)?.jumpToPage(target);
    controllerFor(tabId)?.focus();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
      controllerFor(tabId)?.focus();
    }
  };

  const of = hasLabels ? `(${page + 1} of ${doc.pageCount})` : `of ${doc.pageCount}`;
  // With "of 24" collapsed, the tooltip still gives the count.
  const countHidden = useCollapsed().has("page-count");
  return (
    <>
      <FitItem id="page-arrows" priority={FIT_PRIORITY.pageArrows}>
        <IconButton
          icon={ArrowUp}
          label="Previous page"
          tip={"Previous page  PgUp"}
          inert={page <= 0}
          onClick={() => controllerFor(tabId)?.previousPage()}
        />
        <IconButton
          icon={ArrowDown}
          label="Next page"
          tip={"Next page  PgDn"}
          inert={page >= doc.pageCount - 1}
          onClick={() => controllerFor(tabId)?.nextPage()}
        />
      </FitItem>
      <label
        className={cx(controls.field, styles.pageInput)}
        style={{ width: `max(48px, calc(${chars + 1}ch + 2 * var(--space-2) + 2px))` }}
        data-tip={countHidden ? `Go to page, ${of}  Ctrl+G` : "Go to page  Ctrl+G"}
      >
        <input
          ref={input}
          value={text}
          aria-label="Page number"
          inputMode={hasLabels ? "text" : "numeric"}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => event.target.select()}
          onBlur={() => setDraft(null)}
          onKeyDown={onKeyDown}
        />
      </label>
      <FitItem id="page-count" priority={FIT_PRIORITY.pageCount}>
        <span className={styles.of}>{of}</span>
      </FitItem>
    </>
  );
}

function ZoomControl({ tabId, view }: { tabId: string; view: ViewState }) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? formatZoom(view.zoom);
  const menu = useMenu();
  const chevron = useRef<HTMLButtonElement>(null);

  const controller = () => controllerFor(tabId);
  const commit = () => {
    setDraft(null);
    const zoom = parseZoomInput(text);
    if (zoom !== null) controller()?.zoomTo(zoom);
  };

  const items: MenuEntry[] = [
    ...fitItems(tabId, view),
    { type: "separator", id: "s" },
    ...ZOOM_PRESETS.map(
      (preset): MenuEntry => ({
        id: `z${preset}`,
        label: formatZoom(preset),
        checked: !view.fit && preset !== 1 && Math.abs(view.zoom - preset) < 1e-6,
        onSelect: () => controller()?.zoomTo(preset),
      }),
    ),
  ];

  return (
    <>
      <FitItem id="zoom-steps" priority={FIT_PRIORITY.zoomSteps}>
        <IconButton
          icon={Minus}
          label="Zoom out"
          tip={"Zoom out  Ctrl+Minus"}
          onClick={() => controller()?.zoomStep(-1)}
        />
      </FitItem>
      <FitItem id="zoom-box" priority={FIT_PRIORITY.zoomBox}>
        <div className={cx(controls.field, styles.zoomBox)}>
          <input
            value={text}
            aria-label="Zoom"
            role="combobox"
            aria-expanded={Boolean(menu.anchor)}
            aria-haspopup="menu"
            onChange={(event) => setDraft(event.target.value)}
            onFocus={(event) => event.target.select()}
            onBlur={() => setDraft(null)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                setDraft(null);
                controller()?.focus();
              } else if (event.key === "ArrowDown" && event.altKey) {
                event.preventDefault();
                menu.open(chevron.current!);
              }
            }}
          />
          <IconButton
            ref={chevron}
            icon={ChevronDown}
            small
            label="Zoom options"
            tip={null}
            tabIndex={-1}
            aria-expanded={Boolean(menu.anchor)}
            className={styles.zoomChevron}
            onClick={(event) => menu.toggle(event.currentTarget)}
          />
        </div>
      </FitItem>
      <FitItem id="zoom-steps" priority={FIT_PRIORITY.zoomSteps}>
        <IconButton
          icon={Plus}
          label="Zoom in"
          tip={"Zoom in  Ctrl+Plus"}
          onClick={() => controller()?.zoomStep(1)}
        />
      </FitItem>
      {menu.anchor && (
        <Menu anchor={menu.anchor} label="Zoom" items={items} startOnChecked onClose={menu.close} />
      )}
    </>
  );
}

/** Fit width, Fit page and Actual size: in the zoom menu, and in ⋯ when the zoom box has collapsed. */
function fitItems(tabId: string, view: ViewState): MenuEntry[] {
  const controller = () => controllerFor(tabId);
  return [
    {
      id: "fit-width",
      label: "Fit width",
      checked: view.fit === "width",
      onSelect: () => controller()?.setFit("width"),
    },
    {
      id: "fit-page",
      label: "Fit page",
      checked: view.fit === "page",
      onSelect: () => controller()?.setFit("page"),
    },
    {
      id: "actual",
      label: "Actual size",
      checked: !view.fit && Math.abs(view.zoom - 1) < 1e-6,
      onSelect: () => controller()?.zoomTo(1),
    },
  ];
}

/** Read tools that collapsed into ⋯ (fit.ts). Dark pages is always there. */
function readOverflow(tabId: string, view: ViewState | undefined, collapsed: ReadonlySet<string>): MenuEntry[] {
  if (view?.mode !== "read") return [];
  const entries: MenuEntry[] = [];
  if (collapsed.has("read-pointer")) {
    entries.push(
      {
        id: "o-select",
        label: "Select text",
        icon: TextCursor,
        shortcut: "V",
        radio: true,
        checked: view.tool === "select",
        onSelect: () => useViews.getState().patch(tabId, { tool: "select" }),
      },
      {
        id: "o-hand",
        label: "Hand",
        icon: Hand,
        shortcut: "H",
        radio: true,
        checked: view.tool === "hand",
        onSelect: () => useViews.getState().patch(tabId, { tool: "hand" }),
      },
    );
  }
  if (collapsed.has("read-rotate")) {
    entries.push({
      id: "o-rotate",
      label: "Rotate view",
      icon: RotateCw,
      shortcut: "Ctrl+Shift+Plus",
      onSelect: () => controllerFor(tabId)?.rotate(1),
    });
  }
  return entries;
}

/** Page and zoom controls that collapsed into ⋯ (fit.ts). */
function viewOverflow(
  tabId: string,
  doc: DocumentInfo | undefined,
  view: ViewState | undefined,
  collapsed: ReadonlySet<string>,
): MenuEntry[] {
  if (!doc || !view || view.mode === "organize") return [];
  const controller = () => controllerFor(tabId);
  const entries: MenuEntry[] = [];
  if (collapsed.has("page-arrows")) {
    entries.push(
      {
        id: "o-previous",
        label: "Previous page",
        icon: ArrowUp,
        shortcut: "PgUp",
        disabled: view.page <= 0,
        onSelect: () => controller()?.previousPage(),
      },
      {
        id: "o-next",
        label: "Next page",
        icon: ArrowDown,
        shortcut: "PgDn",
        disabled: view.page >= doc.pageCount - 1,
        onSelect: () => controller()?.nextPage(),
      },
    );
  }
  if (collapsed.has("zoom-steps")) {
    entries.push(
      { id: "o-zoom-out", label: "Zoom out", icon: Minus, shortcut: "Ctrl+Minus", onSelect: () => controller()?.zoomStep(-1) },
      { id: "o-zoom-in", label: "Zoom in", icon: Plus, shortcut: "Ctrl+Plus", onSelect: () => controller()?.zoomStep(1) },
    );
  }
  if (collapsed.has("zoom-box")) {
    entries.push({ type: "header", id: "o-zoom", label: `Zoom ${formatZoom(view.zoom)}` }, ...fitItems(tabId, view));
  }
  return entries;
}

function formItems(doc: DocumentInfo | undefined, highlight: boolean): MenuEntry[] {
  if (!doc?.hasForm || doc.needsRepair) return [];
  const canFill = doc.permissions.fillForms;
  return [
    { type: "separator", id: "s-form" },
    {
      id: "highlight-fields",
      label: "Highlight form fields",
      checked: highlight,
      onSelect: () => useSettings.getState().setHighlightFields(!highlight),
    },
    { id: "reset-form", label: "Reset form", disabled: !canFill, onSelect: () => void resetFields(doc.docId) },
    {
      id: "flatten-form",
      label: "Flatten form…",
      disabled: !canFill || Boolean(formFlattenBlocked(doc)),
      onSelect: () => useUi.getState().openDialog("flattenForm"),
    },
  ];
}

function MoreMenu(props: { hasDocument: boolean; doc?: DocumentInfo; tabId: string; view?: ViewState }) {
  const menu = useMenu();
  return (
    <>
      <IconButton
        icon={Ellipsis}
        label="More"
        tipAlign="end"
        aria-haspopup="menu"
        aria-expanded={Boolean(menu.anchor)}
        onClick={(event) => menu.toggle(event.currentTarget)}
      />
      {menu.anchor && <MoreMenuList {...props} anchor={menu.anchor} onClose={menu.close} />}
    </>
  );
}

/** The open ⋯ menu: first what collapsed out of the toolbar, then the document commands. */
function MoreMenuList({
  hasDocument,
  doc,
  tabId,
  view,
  anchor,
  onClose,
}: {
  hasDocument: boolean;
  doc?: DocumentInfo;
  tabId: string;
  view?: ViewState;
  anchor: HTMLElement;
  onClose: (reason: "select" | "dismiss") => void;
}) {
  const docId = doc?.docId;
  const mode = view?.mode;
  const collapsed = useCollapsed();
  const annotateOverflow = useAnnotateOverflow(tabId, doc, mode === "annotate" ? collapsed : null);
  const organizeOverflow = useOrganizeOverflow(tabId, doc, mode === "organize" ? collapsed : null);
  // In toolbar order: the mode's tools, then the view controls.
  const overflow = [
    [...readOverflow(tabId, view, collapsed), ...annotateOverflow, ...organizeOverflow],
    viewOverflow(tabId, doc, view, collapsed),
  ]
    .filter((group) => group.length > 0)
    .flatMap((group, index): MenuEntry[] => [...group, { type: "separator", id: `s-overflow-${index}` }]);
  const theme = useSettings((state) => state.theme);
  const darkPages = useSettings((state) => state.darkPages);
  const highlightFields = useSettings((state) => state.highlightFields);
  const edit = useEdits((state) => (docId ? state.docs[docId] : undefined));
  const themes: [Theme, string][] = [
    ["system", "System theme"],
    ["light", "Light theme"],
    ["dark", "Dark theme"],
  ];
  const items: MenuEntry[] = [
    ...overflow,
    { id: "open", label: "Open…", shortcut: "Ctrl+O", onSelect: () => runCommand("openFile") },
    {
      id: "save",
      label: "Save",
      shortcut: "Ctrl+S",
      disabled: !hasDocument || !edit?.dirty,
      onSelect: () => runCommand("save"),
    },
    {
      id: "save-as",
      label: "Save as…",
      shortcut: "Ctrl+Shift+S",
      disabled: !hasDocument,
      onSelect: () => runCommand("saveAs"),
    },
    {
      id: "save-flattened",
      label: "Save flattened copy…",
      disabled: !doc?.permissions.modify || doc.needsRepair || edit?.saving,
      onSelect: () => runCommand("saveFlattenedCopy"),
    },
    {
      id: "print",
      label: "Print…",
      shortcut: "Ctrl+P",
      disabled: !hasDocument,
      onSelect: () => runCommand("print"),
    },
    { type: "separator", id: "s0" },
    {
      id: "undo",
      label: undoText(edit, "undo"),
      shortcut: "Ctrl+Z",
      disabled: !edit?.canUndo,
      onSelect: () => runCommand("undo"),
    },
    {
      id: "redo",
      label: undoText(edit, "redo"),
      shortcut: "Ctrl+Y",
      disabled: !edit?.canRedo,
      onSelect: () => runCommand("redo"),
    },
    { type: "separator", id: "s0b" },
    {
      id: "folder",
      label: "Show in folder",
      disabled: !hasDocument,
      onSelect: () => runCommand("showInFolder"),
    },
    {
      id: "properties",
      label: "Document properties",
      shortcut: "Ctrl+D",
      disabled: !hasDocument,
      onSelect: () => runCommand("documentProperties"),
    },
    ...formItems(doc, highlightFields),
    ...(doc && mode === "organize" ? organizeMenuItems(tabId, doc) : []),
    { type: "separator", id: "s1" },
    ...themes.map(
      ([value, label]): MenuEntry => ({
        id: value,
        label,
        radio: true,
        checked: theme === value,
        onSelect: () => useSettings.getState().setTheme(value),
      }),
    ),
    {
      id: "dark-pages",
      label: "Dark pages",
      checked: darkPages,
      onSelect: () => useSettings.getState().setDarkPages(!darkPages),
    },
    { type: "separator", id: "s2" },
    { id: "settings", label: "Settings", shortcut: "Ctrl+,", onSelect: () => runCommand("settings") },
    {
      id: "shortcuts",
      label: "Keyboard shortcuts",
      shortcut: "Ctrl+/",
      onSelect: () => runCommand("shortcutsSheet"),
    },
    { id: "about", label: "About Arno", onSelect: () => runCommand("about") },
  ];
  return <Menu anchor={anchor} label="More" align="end" items={items} onClose={onClose} />;
}

const MODES: SegmentItem<Mode>[] = [
  { value: "read", label: "Read", icon: BookOpen, tip: "Read  Alt+1" },
  { value: "annotate", label: "Annotate", icon: PencilLine, tip: "Annotate  Alt+2" },
  { value: "organize", label: "Organize", icon: LayoutGrid, tip: "Organize  Alt+3" },
];

/** Width of the mode switch as icons: three 32px segments and two 2px gaps. */
const MODE_ICONS_WIDTH = 3 * 32 + 2 * 2;

export function Toolbar({ tabId, doc, view }: { tabId: string; doc?: DocumentInfo; view?: ViewState }) {
  const patch = useViews((state) => state.patch);
  const darkPages = useSettings((state) => state.darkPages);
  const enabled = Boolean(doc && view);
  const findOpen = useFind((state) => Boolean(state.tabs[tabId]?.open));

  const announce = useAnnouncedPage(view?.page, doc?.pageCount);
  const organizing = view?.mode === "organize";
  const toolbar = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const collapsed = useToolbarFit(toolbar, spacer);

  return (
    <CollapsedContext.Provider value={collapsed}>
      <div ref={toolbar} className={styles.toolbar} role="toolbar" aria-label="Document" data-mode={view?.mode}>
        <IconButton
          icon={PanelLeft}
          label="Sidebar"
          tip={organizing ? "Sidebar\nThe page grid already shows every page" : "Sidebar  F4"}
          pressed={Boolean(view?.sidebarOpen) && !organizing}
          inert={!enabled || organizing}
          onClick={() => view && patch(tabId, { sidebarOpen: !view.sidebarOpen })}
        />
        <FitItem id="mode-labels" priority={FIT_PRIORITY.modeLabels} compact estimate={MODE_ICONS_WIDTH}>
          {(icons) => (
            <Segmented
              label="Mode"
              variant={icons ? "icons" : "text"}
              items={MODES}
              value={view?.mode ?? "read"}
              onChange={(mode) => setMode(tabId, mode)}
            />
          )}
        </FitItem>
        <Divider />
        {view?.mode === "annotate" && doc ? (
          <AnnotateToolbar tabId={tabId} doc={doc} />
        ) : organizing && doc ? (
          <OrganizeToolbar tabId={tabId} doc={doc} />
        ) : (
          <div className={styles.group}>
            <FitItem id="read-pointer" priority={FIT_PRIORITY.tool}>
              <Segmented<Tool>
                label="Pointer"
                variant="icons"
                items={[
                  { value: "select", label: "Select text", icon: TextCursor, tip: "Select text  V" },
                  { value: "hand", label: "Hand", icon: Hand, tip: "Hand  H" },
                ]}
                value={view?.tool ?? "select"}
                onChange={(tool) => patch(tabId, { tool })}
              />
            </FitItem>
            <FitItem id="read-rotate" priority={FIT_PRIORITY.tool}>
              <IconButton
                icon={RotateCw}
                label="Rotate view"
                tip={"Rotate view  Ctrl+Shift+Plus"}
                inert={!enabled}
                onClick={() => controllerFor(tabId)?.rotate(1)}
              />
            </FitItem>
            {/* Dark pages is always in ⋯ as well. */}
            <FitItem id="read-dark" priority={FIT_PRIORITY.tool}>
              <IconButton
                icon={Moon}
                label="Dark pages"
                pressed={darkPages}
                onClick={() => useSettings.getState().setDarkPages(!darkPages)}
              />
            </FitItem>
          </div>
        )}
        <div ref={spacer} className={styles.spacer} />
        {doc && <SaveButton docId={doc.docId} />}
        {doc && view && organizing && <OrganizeStatus tabId={tabId} doc={doc} />}
        {doc && view && !organizing && (
          <div className={styles.group}>
            <PageIndicator tabId={tabId} doc={doc} page={view.page} />
            <Divider />
            <ZoomControl tabId={tabId} view={view} />
            <Divider />
          </div>
        )}
        {!organizing && (
          <IconButton
            icon={Search}
            label="Find"
            tip={"Find  Ctrl+F"}
            tipAlign="end"
            pressed={findOpen}
            inert={!enabled}
            onClick={() => (findOpen ? dismissFind(tabId) : openFind(tabId))}
          />
        )}
        <MoreMenu hasDocument={enabled} doc={doc} tabId={tabId} view={view} />
        <span className="visually-hidden" aria-live="polite">
          {organizing ? "" : announce}
        </span>
      </div>
    </CollapsedContext.Provider>
  );
}

/** DESIGN.md 2.3: a quiet Save button only while there is something to save. */
function SaveButton({ docId }: { docId: string }) {
  const dirty = useEdits((state) => Boolean(state.docs[docId]?.dirty));
  const saving = useEdits((state) => Boolean(state.docs[docId]?.saving));
  if (!dirty) return null;
  return (
    <Button
      variant="subtle"
      className={styles.save}
      data-tip={"Save  Ctrl+S"}
      aria-disabled={saving || undefined}
      onClick={() => !saving && runCommand("save")}
    >
      {saving ? "Saving…" : "Save"}
    </Button>
  );
}

/** "Page 3 of 24", announced once scrolling settles. */
function useAnnouncedPage(page: number | undefined, count: number | undefined) {
  const [text, setText] = useState("");
  useEffect(() => {
    if (page === undefined || count === undefined) return;
    const timer = window.setTimeout(() => setText(`Page ${page + 1} of ${count}`), 600);
    return () => window.clearTimeout(timer);
  }, [page, count]);
  return text;
}
