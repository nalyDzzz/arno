// SPDX-License-Identifier: GPL-3.0-or-later
// Organize mode tools (DESIGN.md 2.3): Insert (split: blank page, pages from
// file, images), Rotate left, Rotate right, Duplicate, Delete, Extract,
// Split, then Undo and Redo. On the right: "3 of 24 selected" and the
// thumbnail size slider. A tool that can't act says why in its tooltip.
// What doesn't fit moves into ⋯ (chrome/fit.ts).
import {
  ChevronDown,
  Copy,
  FilePlus,
  FileOutput,
  Image,
  Redo2,
  RotateCcw,
  RotateCw,
  Scissors,
  Trash2,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import type { CSSProperties } from "react";
import { Divider, Icon, IconButton } from "../components/controls";
import { FIT_PRIORITY } from "../chrome/fit";
import { FitItem } from "../chrome/FitItem";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import { runCommand } from "../app/commands";
import type { DocumentInfo } from "../lib/api/types";
import { chooseImages, choosePdfs } from "../lib/api/organize";
import { undoText, useEdits } from "../stores/edits";
import { showToast } from "../stores/toasts";
import { asAppError } from "../lib/api";
import { editErrorText } from "../document/errorText";
import { deletePages, duplicatePages, insertBlankPage, rotatePages } from "./actions";
import { MAX_SIZE, MIN_SIZE } from "./gridLayout";
import { extractPages } from "./jobs";
import { organizeBlock, toolTip } from "./permissions";
import { useOrganize, useSelection } from "./store";
import styles from "./OrganizeToolbar.module.css";

const NOTHING_SELECTED = "Select pages first";

export async function chooseInsertFile(tabId: string) {
  try {
    const [path] = await choosePdfs(false);
    if (path) useOrganize.getState().openDialog({ kind: "insertFile", tabId, path });
  } catch (error) {
    showToast({ kind: "error", text: editErrorText(asAppError(error), "import") });
  }
}

export async function chooseInsertImages(tabId: string) {
  try {
    const paths = await chooseImages();
    if (paths.length) useOrganize.getState().openDialog({ kind: "insertImages", tabId, paths });
  } catch (error) {
    showToast({ kind: "error", text: editErrorText(asAppError(error), "import") });
  }
}

function insertItems(tabId: string): MenuEntry[] {
  return [
    { id: "blank-before", label: "Blank page before", onSelect: () => void insertBlankPage(tabId, "before") },
    { id: "blank-after", label: "Blank page after", onSelect: () => void insertBlankPage(tabId, "after") },
    { type: "separator", id: "s" },
    { id: "file", label: "Pages from file…", icon: FilePlus, onSelect: () => void chooseInsertFile(tabId) },
    { id: "images", label: "Images…", icon: Image, onSelect: () => void chooseInsertImages(tabId) },
  ];
}

function InsertButton({ tabId, blocked }: { tabId: string; blocked: string | null }) {
  const menu = useMenu();
  const items = insertItems(tabId);
  return (
    <span className={styles.split}>
      <IconButton
        icon={FilePlus}
        label="Insert blank page"
        tip={toolTip("Insert blank page", blocked)}
        inert={Boolean(blocked)}
        className={styles.action}
        onClick={() => void insertBlankPage(tabId, "after")}
      />
      <IconButton
        icon={ChevronDown}
        iconSize={14}
        label="More insert options"
        tip={toolTip("More insert options", blocked)}
        className={styles.chevron}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu.anchor)}
        inert={Boolean(blocked)}
        onClick={(event) => menu.toggle(event.currentTarget)}
      />
      {menu.anchor && <Menu anchor={menu.anchor} label="Insert" items={items} onClose={menu.close} />}
    </span>
  );
}

interface OrganizeTool {
  id: string;
  icon: LucideIcon;
  label: string;
  /** Tooltip text with the shortcut. */
  tip: string;
  shortcut?: string;
  reason?: string | null;
  run: () => void;
}

/** The page actions after Insert, with why each can't act right now. */
function organizeTools(tabId: string, doc: DocumentInfo, count: number): OrganizeTool[] {
  const empty = count === 0 ? NOTHING_SELECTED : undefined;
  const pages = organizeBlock(doc, "pages");
  const duplicate = organizeBlock(doc, "duplicate");
  const output = organizeBlock(doc, "output");
  const all = count >= doc.pageCount ? "A document needs at least one page" : undefined;
  return [
    {
      id: "org-rotate-left",
      icon: RotateCcw,
      label: "Rotate left",
      tip: "Rotate left  Shift+R",
      shortcut: "Shift+R",
      reason: pages ?? empty,
      run: () => void rotatePages(tabId, -1),
    },
    {
      id: "org-rotate-right",
      icon: RotateCw,
      label: "Rotate right",
      tip: "Rotate right  R",
      shortcut: "R",
      reason: pages ?? empty,
      run: () => void rotatePages(tabId, 1),
    },
    {
      id: "org-duplicate",
      icon: Copy,
      label: "Duplicate",
      tip: "Duplicate",
      reason: duplicate ?? empty,
      run: () => void duplicatePages(tabId),
    },
    {
      id: "org-delete",
      icon: Trash2,
      label: "Delete pages",
      tip: "Delete pages  Delete",
      shortcut: "Delete",
      reason: pages ?? empty ?? all,
      run: () => void deletePages(tabId),
    },
    {
      id: "org-extract",
      icon: FileOutput,
      label: "Extract pages",
      tip: "Extract pages",
      reason: output ?? empty,
      run: () => void extractPages(tabId),
    },
    {
      id: "org-split",
      icon: Scissors,
      label: "Split document",
      tip: "Split document",
      reason: output,
      run: () => useOrganize.getState().openDialog({ kind: "split", tabId }),
    },
  ];
}

export function OrganizeToolbar({ tabId, doc }: { tabId: string; doc: DocumentInfo }) {
  const edit = useEdits((state) => state.docs[doc.docId]);
  const tools = organizeTools(tabId, doc, useSelection(tabId).selected.size);
  return (
    <div className={styles.tools}>
      <FitItem id="org-insert" priority={FIT_PRIORITY.tool}>
        <InsertButton tabId={tabId} blocked={organizeBlock(doc, "pages")} />
      </FitItem>
      {tools.map((tool) => (
        <FitItem key={tool.id} id={tool.id} priority={FIT_PRIORITY.tool}>
          <IconButton
            icon={tool.icon}
            label={tool.label}
            tip={toolTip(tool.tip, tool.reason ?? null)}
            inert={Boolean(tool.reason)}
            onClick={tool.run}
          />
        </FitItem>
      ))}
      <FitItem id="org-history" priority={FIT_PRIORITY.history}>
        <Divider />
        <IconButton
          icon={Undo2}
          label="Undo"
          tip={`${undoText(edit, "undo")}  Ctrl+Z`}
          inert={!edit?.canUndo}
          onClick={() => runCommand("undo")}
        />
        <IconButton
          icon={Redo2}
          label="Redo"
          tip={`${undoText(edit, "redo")}  Ctrl+Y`}
          inert={!edit?.canRedo}
          onClick={() => runCommand("redo")}
        />
      </FitItem>
    </div>
  );
}

/**
 * ⋯ entries for the Organize tools and status that collapsed out of the
 * toolbar. `collapsed` is null outside Organize mode.
 */
export function useOrganizeOverflow(
  tabId: string,
  doc: DocumentInfo | undefined,
  collapsed: ReadonlySet<string> | null,
): MenuEntry[] {
  const selection = useSelection(tabId);
  const size = useOrganize((state) => state.size);
  if (!doc || !collapsed) return [];
  const tools = organizeTools(tabId, doc, selection.selected.size);
  const entries: MenuEntry[] = [];
  if (collapsed.has("org-count")) {
    entries.push({ type: "header", id: "o-count", label: countText(selection.selected.size, doc.pageCount) });
  }
  if (collapsed.has("org-insert")) {
    const blocked = organizeBlock(doc, "pages");
    entries.push(
      { type: "header", id: "o-insert", label: "Insert" },
      ...insertItems(tabId).map(
        (entry): MenuEntry =>
          entry.type === "separator" || entry.type === "header"
            ? { ...entry, id: `o-insert-${entry.id}` }
            : { ...entry, id: `o-insert-${entry.id}`, disabled: Boolean(blocked), title: blocked ?? undefined },
      ),
    );
  }
  for (const tool of tools) {
    if (!collapsed.has(tool.id)) continue;
    entries.push({
      id: `o-${tool.id}`,
      label: tool.label,
      icon: tool.icon,
      shortcut: tool.shortcut,
      disabled: Boolean(tool.reason),
      title: tool.reason ?? undefined,
      onSelect: tool.run,
    });
  }
  if (collapsed.has("org-size")) {
    const setSize = useOrganize.getState().setSize;
    entries.push(
      { id: "o-larger", label: "Larger thumbnails", disabled: size >= MAX_SIZE, onSelect: () => setSize(size + 40) },
      { id: "o-smaller", label: "Smaller thumbnails", disabled: size <= MIN_SIZE, onSelect: () => setSize(size - 40) },
    );
  }
  return entries;
}

function countText(count: number, pageCount: number) {
  return count ? `${count} of ${pageCount} selected` : `${pageCount} ${pageCount === 1 ? "page" : "pages"}`;
}

/** The right zone in Organize: selection count and thumbnail size. */
export function OrganizeStatus({ tabId, doc }: { tabId: string; doc: DocumentInfo }) {
  const selection = useSelection(tabId);
  const size = useOrganize((state) => state.size);
  const setSize = useOrganize((state) => state.setSize);
  const count = selection.selected.size;
  return (
    <div className={styles.status}>
      <FitItem id="org-count" priority={FIT_PRIORITY.selectionCount}>
        <span className={styles.count} aria-live="polite">
          {countText(count, doc.pageCount)}
        </span>
      </FitItem>
      <FitItem id="org-size" priority={FIT_PRIORITY.thumbnailSize}>
        <Divider />
        <label className={styles.slider} data-tip={"Thumbnail size  Ctrl+wheel"}>
          <Icon icon={Image} size={14} />
          <input
            type="range"
            min={MIN_SIZE}
            max={MAX_SIZE}
            step={8}
            value={size}
            aria-label="Thumbnail size"
            aria-valuetext={`${size} pixels`}
            style={{ "--fill": `${((size - MIN_SIZE) / (MAX_SIZE - MIN_SIZE)) * 100}%` } as CSSProperties}
            onChange={(event) => setSize(Number(event.target.value))}
            onKeyDown={(event) => {
              // DESIGN.md 6: PgUp/PgDn step ten times as far.
              if (event.key !== "PageUp" && event.key !== "PageDown") return;
              event.preventDefault();
              setSize(size + (event.key === "PageUp" ? 80 : -80));
            }}
          />
          <Icon icon={Image} size={20} />
        </label>
      </FitItem>
    </div>
  );
}
