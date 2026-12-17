// SPDX-License-Identifier: GPL-3.0-or-later
// Organize mode tools (DESIGN.md 2.3): Insert (split: blank page, pages from
// file, images), Rotate left, Rotate right, Duplicate, Delete, Extract,
// Split, then Undo and Redo. On the right: "3 of 24 selected" and the
// thumbnail size slider. A tool that can't act says why in its tooltip.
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
} from "lucide-react";
import type { CSSProperties } from "react";
import { Divider, Icon, IconButton } from "../components/controls";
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

function InsertButton({ tabId, blocked }: { tabId: string; blocked: string | null }) {
  const menu = useMenu();
  const items: MenuEntry[] = [
    { id: "blank-before", label: "Blank page before", onSelect: () => void insertBlankPage(tabId, "before") },
    { id: "blank-after", label: "Blank page after", onSelect: () => void insertBlankPage(tabId, "after") },
    { type: "separator", id: "s" },
    { id: "file", label: "Pages from file…", icon: FilePlus, onSelect: () => void chooseInsertFile(tabId) },
    { id: "images", label: "Images…", icon: Image, onSelect: () => void chooseInsertImages(tabId) },
  ];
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

export function OrganizeToolbar({ tabId, doc }: { tabId: string; doc: DocumentInfo }) {
  const selection = useSelection(tabId);
  const edit = useEdits((state) => state.docs[doc.docId]);
  const count = selection.selected.size;
  const empty = count === 0 ? NOTHING_SELECTED : undefined;
  const pages = organizeBlock(doc, "pages");
  const duplicate = organizeBlock(doc, "duplicate");
  const output = organizeBlock(doc, "output");
  const all = count >= doc.pageCount ? "A document needs at least one page" : undefined;
  return (
    <div className={styles.tools}>
      <InsertButton tabId={tabId} blocked={pages} />
      <IconButton
        icon={RotateCcw}
        label="Rotate left"
        tip={toolTip("Rotate left  Shift+R", pages, empty)}
        inert={Boolean(pages || empty)}
        onClick={() => void rotatePages(tabId, -1)}
      />
      <IconButton
        icon={RotateCw}
        label="Rotate right"
        tip={toolTip("Rotate right  R", pages, empty)}
        inert={Boolean(pages || empty)}
        onClick={() => void rotatePages(tabId, 1)}
      />
      <IconButton
        icon={Copy}
        label="Duplicate"
        tip={toolTip("Duplicate", duplicate, empty)}
        inert={Boolean(duplicate || empty)}
        onClick={() => void duplicatePages(tabId)}
      />
      <IconButton
        icon={Trash2}
        label="Delete pages"
        tip={toolTip("Delete pages  Delete", pages, empty ?? all)}
        inert={Boolean(pages || empty || all)}
        onClick={() => void deletePages(tabId)}
      />
      <IconButton
        icon={FileOutput}
        label="Extract pages"
        tip={toolTip("Extract pages", output, empty)}
        inert={Boolean(output || empty)}
        onClick={() => void extractPages(tabId)}
      />
      <IconButton
        icon={Scissors}
        label="Split document"
        tip={toolTip("Split document", output)}
        inert={Boolean(output)}
        onClick={() => useOrganize.getState().openDialog({ kind: "split", tabId })}
      />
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
    </div>
  );
}

/** The right zone in Organize: selection count and thumbnail size. */
export function OrganizeStatus({ tabId, doc }: { tabId: string; doc: DocumentInfo }) {
  const selection = useSelection(tabId);
  const size = useOrganize((state) => state.size);
  const setSize = useOrganize((state) => state.setSize);
  const count = selection.selected.size;
  return (
    <div className={styles.status}>
      <span className={styles.count} aria-live="polite">
        {count ? `${count} of ${doc.pageCount} selected` : `${doc.pageCount} ${doc.pageCount === 1 ? "page" : "pages"}`}
      </span>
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
    </div>
  );
}
