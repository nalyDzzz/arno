// SPDX-License-Identifier: GPL-3.0-or-later
// Quick annotate (DESIGN.md 2.3): a small bar above a text selection in Read
// mode with Copy, Highlight (last-used color, chevron for others), Underline,
// Strikeout and Add note. It closes when the selection clears; Tab moves in.
import { ChevronDown, Copy, Highlighter, MessageSquarePlus, Strikethrough, Underline } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { focusQuietly } from "../app/focus";
import { useContextMenuOpen } from "../components/ContextMenu";
import { IconButton } from "../components/controls";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import { Popover } from "../components/Popover";
import type { DocumentInfo } from "../lib/api/types";
import { showToast } from "../stores/toasts";
import { copySelection, selectedPageText } from "../viewer/pageText";
import { markupSelection, noteOnSelection } from "./actions";
import { useAnnotate } from "./store";
import { colorCss, hexToColor, sameColor, TOOLS, type MarkupTool } from "./tools";
import styles from "./AnnotateToolbar.module.css";

/** The selection's range while it sits in this viewer and the pointer is up. */
function useSettledSelection(scroller: RefObject<HTMLElement | null>, enabled: boolean) {
  const [range, setRange] = useState<Range | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let pressed = false;
    let timer: number | undefined;
    const update = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const selection = window.getSelection();
        const element = scroller.current;
        if (pressed || !selection || selection.isCollapsed || selection.rangeCount === 0 || !element) {
          setRange(null);
          return;
        }
        const current = selection.getRangeAt(0);
        const inside = element.contains(current.commonAncestorContainer) && selectedPageText().trim().length > 0;
        setRange(inside ? current.cloneRange() : null);
      }, 120);
    };
    const down = (event: PointerEvent) => {
      if ((event.target as Element).closest?.("[data-quick-annotate], [role=menu]")) return;
      if (event.button !== 0) return;
      pressed = true;
      setRange(null);
    };
    const up = () => {
      pressed = false;
      update();
    };
    document.addEventListener("selectionchange", update);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("keyup", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("keyup", update);
    };
  }, [scroller, enabled]);
  return enabled ? range : null;
}

export function QuickAnnotateBar({
  tabId,
  doc,
  scroller,
  enabled,
}: {
  tabId: string;
  doc: DocumentInfo;
  scroller: RefObject<HTMLElement | null>;
  enabled: boolean;
}) {
  const range = useSettledSelection(scroller, enabled);
  // A context menu on the selection offers the same actions.
  const menuOpen = useContextMenuOpen();
  const highlight = useAnnotate((state) => state.styles.highlight.color);
  const colors = useMenu();
  const bar = useRef<HTMLDivElement>(null);
  const canAnnotate = doc.permissions.annotate && !doc.needsRepair;

  // Tab from the page moves into the bar (DESIGN.md 2.3).
  useEffect(() => {
    if (!range) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.shiftKey || event.ctrlKey || event.altKey) return;
      if (!scroller.current?.contains(document.activeElement) && document.activeElement !== document.body) return;
      const first = bar.current?.querySelector<HTMLElement>("button");
      if (!first) return;
      event.preventDefault();
      first.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [range, scroller]);

  if (!range || menuOpen) return null;

  // The bar closes with the selection; keyboard focus goes back to the page.
  const refocus = () => {
    const active = document.activeElement;
    if (!active || active === document.body || bar.current?.contains(active)) {
      focusQuietly(scroller.current);
    }
  };
  const markup = (tool: MarkupTool) =>
    void markupSelection(doc.docId, tool)
      .then((made) => {
        if (made.length === 0) showToast({ kind: "error", text: "Arno couldn't find text to mark up in the selection." });
      })
      .finally(refocus);

  const colorItems: MenuEntry[] = TOOLS.highlight.palette.map((swatch) => ({
    id: swatch.hex,
    label: swatch.name,
    swatch: swatch.hex,
    radio: true,
    checked: sameColor(hexToColor(swatch.hex), highlight),
    onSelect: () => {
      useAnnotate.getState().setStyle("highlight", { color: hexToColor(swatch.hex) });
      markup("highlight");
    },
  }));

  return (
    <Popover
      anchor={() => {
        const rects = range.getClientRects();
        const first = rects[0];
        return first && first.width + first.height > 0 ? first : range.getBoundingClientRect();
      }}
      label="Quick annotate"
      role="toolbar"
      side="above"
      focus={false}
      className={styles.quickBar}
      keepOpenFor={(target) => Boolean(scroller.current?.contains(target))}
      onClose={(reason) => {
        if (reason === "escape") window.getSelection()?.removeAllRanges();
      }}
    >
      {/* Pressing a button must not clear the text selection it acts on. */}
      <div ref={bar} className={styles.quickButtons} data-quick-annotate onMouseDown={(event) => event.preventDefault()}>
        <IconButton
          icon={Copy}
          label="Copy"
          tip={"Copy  Ctrl+C"}
          tipSide="top"
          onClick={() =>
            void copySelection().then(
              () => showToast({ kind: "success", text: "Copied" }),
              () => showToast({ kind: "error", text: "Arno couldn't copy the text." }),
            )
          }
        />
        <span className={styles.split}>
          <span className={styles.toolButton}>
            <IconButton
              icon={Highlighter}
              label="Highlight"
              tip="Highlight"
              tipSide="top"
              inert={!canAnnotate}
              onClick={() => markup("highlight")}
            />
            <span className={styles.colorBar} style={{ background: colorCss(highlight) }} aria-hidden="true" />
          </span>
          <IconButton
            icon={ChevronDown}
            iconSize={14}
            label="Highlight color"
            tipSide="top"
            className={styles.chevron}
            aria-haspopup="menu"
            inert={!canAnnotate}
            onClick={(event) => colors.toggle(event.currentTarget)}
          />
        </span>
        <IconButton
          icon={Underline}
          label="Underline"
          tipSide="top"
          inert={!canAnnotate}
          onClick={() => markup("underline")}
        />
        <IconButton
          icon={Strikethrough}
          label="Strikeout"
          tipSide="top"
          inert={!canAnnotate}
          onClick={() => markup("strikeout")}
        />
        <IconButton
          icon={MessageSquarePlus}
          label="Add note"
          tipSide="top"
          inert={!canAnnotate}
          onClick={() => void noteOnSelection(tabId, doc.docId).finally(refocus)}
        />
      </div>
      {colors.anchor && <Menu anchor={colors.anchor} label="Highlight color" items={colorItems} onClose={colors.close} />}
    </Popover>
  );
}
