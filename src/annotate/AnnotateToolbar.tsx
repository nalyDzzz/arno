// SPDX-License-Identifier: GPL-3.0-or-later
// Annotate mode tools (DESIGN.md 2.3): Highlight (split, with colors),
// Underline (split, with squiggly), Strikeout, Note, Pen, Shapes (split),
// Text box, Signature (split, with saved signatures), then the style of the
// active tool or the selected annotation, then Undo and Redo. Tools that
// don't fit move into ⋯ from the right end (chrome/fit.ts).
import { ChevronDown, Redo2, Undo2 } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Divider, IconButton, Segmented, cx } from "../components/controls";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import { Popover } from "../components/Popover";
import { FIT_PRIORITY } from "../chrome/fit";
import { FitItem } from "../chrome/FitItem";
import type { Annotation, AnnotationPatch, DocumentInfo } from "../lib/api/types";
import { pageEdits } from "../document/pageEdits";
import { undoText, useEdits } from "../stores/edits";
import { runCommand } from "../app/commands";
import { showToast } from "../stores/toasts";
import { usePageData } from "../viewer/documentData";
import { signatureName, useSignatures } from "../signature/library";
import { changeAnnotation } from "./actions";
import { chooseTool } from "./mode";
import { formatPoints } from "./PropertiesPopover";
import { useAnnotate, useTabAnnotate } from "./store";
import { nearestChoice, styleSummary } from "./styleSummary";
import { Swatches } from "./Swatches";
import {
  DEFAULT_STYLES,
  FONT_SIZES,
  OPACITIES,
  STROKE_WIDTHS,
  TOOLS,
  colorCss,
  colorName,
  hexToColor,
  sameColor,
  toolForAnnotation,
  type AnnotTool,
  type ShapeTool,
  type StyledTool,
  type ToolStyle,
} from "./tools";
import styles from "./AnnotateToolbar.module.css";
import annotateStyles from "./Annotate.module.css";

function tip(tool: AnnotTool) {
  const info = TOOLS[tool];
  return info.key ? `${info.label}  ${info.key}` : info.label;
}

/** The selected annotation of a tab, kept current as its page reloads. */
function useSelectedAnnotation(tabId: string, doc: DocumentInfo): Annotation | undefined {
  const selected = useTabAnnotate(tabId).selected;
  const list = usePageData(pageEdits(doc).annotations, selected?.page ?? 0);
  return selected ? list?.find((annotation) => annotation.id === selected.id) : undefined;
}

function ToolButton({
  tool,
  active,
  disabled,
  onChoose,
  colorBar,
}: {
  tool: AnnotTool;
  active: AnnotTool;
  disabled: boolean;
  onChoose: (tool: AnnotTool) => void;
  colorBar?: string;
}) {
  const info = TOOLS[tool];
  return (
    <span className={styles.toolButton}>
      <IconButton
        icon={info.icon}
        label={info.label}
        tip={tip(tool)}
        pressed={active === tool}
        inert={disabled}
        onClick={() => onChoose(tool)}
      />
      {colorBar && <span className={styles.colorBar} style={{ background: colorBar }} aria-hidden="true" />}
    </span>
  );
}

/** A tool with a chevron for its variants (DESIGN.md 6: split button). */
function SplitTool({
  tool,
  active,
  disabled,
  onChoose,
  colorBar,
  menuLabel,
  items,
}: {
  tool: AnnotTool;
  active: AnnotTool;
  disabled: boolean;
  onChoose: (tool: AnnotTool) => void;
  colorBar?: string;
  menuLabel: string;
  items: MenuEntry[];
}) {
  const menu = useMenu();
  return (
    <span className={cx(styles.split, active === tool && styles.splitOn)}>
      <ToolButton tool={tool} active={active} disabled={disabled} onChoose={onChoose} colorBar={colorBar} />
      <IconButton
        icon={ChevronDown}
        iconSize={14}
        label={menuLabel}
        tip={menuLabel}
        className={styles.chevron}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu.anchor)}
        inert={disabled}
        onClick={(event) => menu.toggle(event.currentTarget)}
      />
      {menu.anchor && <Menu anchor={menu.anchor} label={menuLabel} items={items} onClose={menu.close} />}
    </span>
  );
}

const SHAPES = ["rectangle", "ellipse", "line", "arrow"] as const;
const UNDERLINES = ["underline", "squiggly"] as const;

/** Saved signatures and the ways to make one: the Signature split's menu, and ⋯ when it has collapsed. */
function signatureMenuItems(
  tabId: string,
  active: AnnotTool,
  choose: (tool: AnnotTool) => void,
  signatures: ReturnType<typeof useSignatures.getState>["items"],
  signatureId: string | null | undefined,
): MenuEntry[] {
  return [
    ...signatures.map(
      (signature): MenuEntry => ({
        id: signature.id,
        label: `${signatureName(signature, signatures)}${signature.temporary ? " (this session)" : ""}`,
        image: signature.dataUrl,
        radio: true,
        checked: signature.id === (signatureId ?? signatures[0]?.id),
        onSelect: () => {
          useAnnotate.getState().setSignature(signature.id);
          if (active !== "signature") choose("signature");
        },
      }),
    ),
    ...(signatures.length ? [{ type: "separator", id: "s" } as MenuEntry] : []),
    {
      id: "new",
      label: "Create signature…",
      onSelect: () => useSignatures.getState().openDialog("signature", undefined, tabId),
    },
    {
      id: "initials",
      label: "Create initials…",
      onSelect: () => useSignatures.getState().openDialog("initials", undefined, tabId),
    },
    {
      id: "manage",
      label: "Manage saved signatures…",
      disabled: signatures.length === 0,
      onSelect: () => useSignatures.getState().openDialog("manage"),
    },
  ];
}

export function AnnotateToolbar({ tabId, doc }: { tabId: string; doc: DocumentInfo }) {
  const tab = useTabAnnotate(tabId);
  const styleMap = useAnnotate((state) => state.styles);
  const signatures = useSignatures((state) => state.items);
  const signatureId = useAnnotate((state) => state.signatureId);
  const edit = useEdits((state) => state.docs[doc.docId]);
  const [shape, setShape] = useState<ShapeTool>("rectangle");
  const [underline, setUnderline] = useState<"underline" | "squiggly">("underline");
  const selection = useSelectedAnnotation(tabId, doc);
  const disabled = !doc.permissions.annotate || doc.needsRepair;
  const choose = (tool: AnnotTool) => void chooseTool(tabId, doc.docId, tool);
  const shownShape: ShapeTool = (SHAPES as readonly AnnotTool[]).includes(tab.tool) ? (tab.tool as ShapeTool) : shape;
  const shownUnderline = tab.tool === "squiggly" || tab.tool === "underline" ? tab.tool : underline;
  // The active tool stays in the row while others move into ⋯.
  const priority = (...tools: readonly AnnotTool[]) =>
    tools.includes(tab.tool) ? FIT_PRIORITY.active : FIT_PRIORITY.tool;

  const highlightColor = styleMap.highlight.color;
  const highlightItems: MenuEntry[] = TOOLS.highlight.palette.map((swatch) => ({
    id: swatch.hex,
    label: swatch.name,
    swatch: swatch.hex,
    radio: true,
    checked: sameColor(hexToColor(swatch.hex), highlightColor),
    onSelect: () => {
      useAnnotate.getState().setStyle("highlight", { color: hexToColor(swatch.hex) });
      if (tab.tool !== "highlight") choose("highlight");
    },
  }));
  const variant = (tool: AnnotTool, set: () => void): MenuEntry => ({
    id: tool,
    label: TOOLS[tool].label,
    icon: TOOLS[tool].icon,
    shortcut: TOOLS[tool].key,
    checked: tab.tool === tool,
    onSelect: () => {
      set();
      if (tab.tool !== tool) choose(tool);
    },
  });

  // Style: the selected annotation's when there is one, else the tool's.
  const selectedTool = selection ? toolForAnnotation(selection) : null;
  const optionsTool: StyledTool | null = selection
    ? selectedTool
    : tab.tool !== "select" && tab.tool !== "signature"
      ? tab.tool
      : null;
  const editable = !disabled && (!selection || selection.editable.restyle);
  const lockReason = selection?.lockedReason;
  const current: Partial<ToolStyle> | null = selection
    ? { color: selection.color ?? DEFAULT_STYLES.note.color, opacity: selection.opacity, strokeWidth: selection.strokeWidth, fontSize: selection.fontSize }
    : optionsTool
      ? styleMap[optionsTool]
      : null;
  const applyStyle = (patch: Partial<ToolStyle>) => {
    if (!optionsTool) return;
    useAnnotate.getState().setStyle(optionsTool, patch);
    if (selection && tab.selected) {
      void changeAnnotation(doc.docId, tab.selected.page, selection.id, patch as AnnotationPatch);
    }
  };

  return (
    <div className={styles.tools} role="group" aria-label="Annotate tools">
      <FitItem id="annot-highlight" priority={priority("highlight")}>
        <SplitTool
          tool="highlight"
          active={tab.tool}
          disabled={disabled}
          onChoose={choose}
          colorBar={colorCss(highlightColor)}
          menuLabel="Highlight color"
          items={highlightItems}
        />
      </FitItem>
      <FitItem id="annot-underline" priority={priority(...UNDERLINES)}>
        <SplitTool
          tool={shownUnderline}
          active={tab.tool}
          disabled={disabled}
          onChoose={choose}
          menuLabel="Underline styles"
          items={[variant("underline", () => setUnderline("underline")), variant("squiggly", () => setUnderline("squiggly"))]}
        />
      </FitItem>
      <FitItem id="annot-strikeout" priority={priority("strikeout")}>
        <ToolButton tool="strikeout" active={tab.tool} disabled={disabled} onChoose={choose} />
      </FitItem>
      <FitItem id="annot-note" priority={priority("note")}>
        <ToolButton tool="note" active={tab.tool} disabled={disabled} onChoose={choose} />
      </FitItem>
      <FitItem id="annot-pen" priority={priority("pen")}>
        <ToolButton tool="pen" active={tab.tool} disabled={disabled} onChoose={choose} />
      </FitItem>
      <FitItem id="annot-shapes" priority={priority(...SHAPES)}>
        <SplitTool
          tool={shownShape}
          active={tab.tool}
          disabled={disabled}
          onChoose={choose}
          menuLabel="More shapes"
          items={SHAPES.map((tool) => variant(tool, () => setShape(tool)))}
        />
      </FitItem>
      <FitItem id="annot-textbox" priority={priority("textbox")}>
        <ToolButton tool="textbox" active={tab.tool} disabled={disabled} onChoose={choose} />
      </FitItem>
      <FitItem id="annot-signature" priority={priority("signature")}>
        <SplitTool
          tool="signature"
          active={tab.tool}
          disabled={disabled}
          onChoose={choose}
          menuLabel="Signatures"
          items={signatureMenuItems(tabId, tab.tool, choose, signatures, signatureId)}
        />
      </FitItem>
      {optionsTool && current && (
        <>
          <Divider />
          <StyleButton
            tool={optionsTool}
            style={current}
            disabled={!editable}
            lockReason={lockReason}
            onChange={applyStyle}
            forSelection={Boolean(selection)}
          />
        </>
      )}
      <FitItem id="annot-history" priority={FIT_PRIORITY.history}>
        <Divider />
        <IconButton
          icon={Undo2}
          label={undoText(edit, "undo")}
          tip={`${undoText(edit, "undo")}  Ctrl+Z`}
          inert={!edit?.canUndo}
          onClick={() => runCommand("undo")}
        />
        <IconButton
          icon={Redo2}
          label={undoText(edit, "redo")}
          tip={`${undoText(edit, "redo")}  Ctrl+Y`}
          inert={!edit?.canRedo}
          onClick={() => runCommand("redo")}
        />
      </FitItem>
    </div>
  );
}

/**
 * ⋯ entries for the Annotate tools that collapsed out of the toolbar.
 * `collapsed` is null outside Annotate mode.
 */
export function useAnnotateOverflow(
  tabId: string,
  doc: DocumentInfo | undefined,
  collapsed: ReadonlySet<string> | null,
): MenuEntry[] {
  const tab = useTabAnnotate(tabId);
  const signatures = useSignatures((state) => state.items);
  const signatureId = useAnnotate((state) => state.signatureId);
  if (!doc || !collapsed) return [];
  const disabled = !doc.permissions.annotate || doc.needsRepair;
  const choose = (tool: AnnotTool) => void chooseTool(tabId, doc.docId, tool);
  const tool = (id: AnnotTool): MenuEntry => ({
    id: `o-${id}`,
    label: TOOLS[id].label,
    icon: TOOLS[id].icon,
    shortcut: TOOLS[id].key,
    checked: tab.tool === id,
    disabled,
    onSelect: () => choose(id),
  });
  const groups: [string, AnnotTool[]][] = [
    ["annot-highlight", ["highlight"]],
    ["annot-underline", [...UNDERLINES]],
    ["annot-strikeout", ["strikeout"]],
    ["annot-note", ["note"]],
    ["annot-pen", ["pen"]],
    ["annot-shapes", [...SHAPES]],
    ["annot-textbox", ["textbox"]],
  ];
  const entries = groups.filter(([id]) => collapsed.has(id)).flatMap(([, tools]) => tools.map(tool));
  if (collapsed.has("annot-signature")) {
    entries.push(
      { type: "header", id: "o-signature-header", label: "Signature" },
      tool("signature"),
      ...signatureMenuItems(tabId, tab.tool, choose, signatures, signatureId).map(
        (entry): MenuEntry => ({
          ...entry,
          id: `o-signature-${entry.id}`,
          ...(entry.type !== "separator" && entry.type !== "header" && disabled ? { disabled: true } : {}),
        }),
      ),
    );
  }
  return entries;
}

/** Says why a locked option can't change, instead of doing nothing. */
function explainLock(reason: string | undefined) {
  if (reason) showToast({ kind: "info", key: "style-locked", text: reason });
}

/**
 * The style of the active tool or the selected annotation: one button that
 * shows the current color and opens a popover with color, opacity, line
 * width and font size, whichever the tool has.
 */
function StyleButton({
  tool,
  style,
  disabled,
  lockReason,
  onChange,
  forSelection,
}: {
  tool: StyledTool;
  style: Partial<ToolStyle>;
  disabled: boolean;
  /** Set when the selected annotation's style is locked. */
  lockReason?: string;
  onChange: (patch: Partial<ToolStyle>) => void;
  forSelection: boolean;
}) {
  const info = TOOLS[tool];
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const what = forSelection ? "Selected annotation" : info.label;
  const summary = styleSummary(info.options, style, colorName);
  const color = info.options.includes("color") ? style.color : undefined;
  return (
    <>
      <button
        ref={button}
        type="button"
        className={styles.styleButton}
        aria-label={summary ? `${what} style: ${summary}` : `${what} style`}
        aria-description={lockReason}
        data-tip={lockReason ?? `${what} style`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        onClick={() => (disabled ? explainLock(lockReason) : setOpen((value) => !value))}
      >
        <i style={{ background: color ? colorCss(color) : undefined }} />
        <ChevronDown size={12} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
      </button>
      {open && !disabled && (
        <StylePopover
          anchor={button}
          tool={tool}
          what={what}
          style={style}
          onChange={onChange}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

const POPOVER_FOCUSABLE = 'button:not([tabindex="-1"]):not([disabled]), select:not([disabled])';

function StylePopover({
  anchor,
  tool,
  what,
  style,
  onChange,
  onClose,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  tool: StyledTool;
  what: string;
  style: Partial<ToolStyle>;
  onChange: (patch: Partial<ToolStyle>) => void;
  onClose: () => void;
}) {
  const info = TOOLS[tool];
  const opacity = nearestChoice(OPACITIES, style.opacity ?? 1);
  const strokeWidth = style.strokeWidth ?? 1;
  const fontSize = style.fontSize ?? 12;
  // Tab stays inside the popover, as in the properties popover's dialog role.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>(POPOVER_FOCUSABLE)];
    const first = items[0];
    const last = items.at(-1);
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  return (
    <Popover
      anchor={() => anchor.current?.getBoundingClientRect() ?? null}
      label={`${what} style`}
      className={annotateStyles.stylePopover}
      onClose={onClose}
      keepOpenFor={(target) => Boolean(anchor.current?.contains(target))}
    >
      <div className={annotateStyles.propertyGrid} onKeyDown={onKeyDown}>
        {info.options.includes("color") && style.color && (
          <>
            <span className={annotateStyles.propertyLabel}>Color</span>
            <Swatches
              label={`${what} color`}
              palette={info.palette}
              value={style.color}
              onChange={(color) => onChange({ color })}
            />
          </>
        )}
        {info.options.includes("opacity") && (
          <>
            <span className={annotateStyles.propertyLabel}>Opacity</span>
            <Segmented
              label={`${what} opacity`}
              className={annotateStyles.compactSegmented}
              items={OPACITIES.map((value) => ({ value: String(value), label: `${Math.round(value * 100)}%` }))}
              value={String(opacity)}
              onChange={(value) => onChange({ opacity: Number(value) })}
            />
          </>
        )}
        {info.options.includes("strokeWidth") && (
          <>
            <label className={annotateStyles.propertyLabel} htmlFor="tool-style-width">
              Line width
            </label>
            <select
              id="tool-style-width"
              className={annotateStyles.select}
              value={String(STROKE_WIDTHS.find((width) => Math.abs(width - strokeWidth) < 0.01) ?? strokeWidth)}
              onChange={(event) => onChange({ strokeWidth: Number(event.target.value) })}
            >
              {[...new Set([...STROKE_WIDTHS, strokeWidth])]
                .sort((a, b) => a - b)
                .map((width) => (
                  <option key={width} value={String(width)}>
                    {formatPoints(width)}
                  </option>
                ))}
            </select>
          </>
        )}
        {info.options.includes("fontSize") && (
          <>
            <label className={annotateStyles.propertyLabel} htmlFor="tool-style-font">
              Font size
            </label>
            <select
              id="tool-style-font"
              className={annotateStyles.select}
              value={String(fontSize)}
              onChange={(event) => onChange({ fontSize: Number(event.target.value) })}
            >
              {[...new Set([...FONT_SIZES, fontSize])]
                .sort((a, b) => a - b)
                .map((size) => (
                  <option key={size} value={String(size)}>
                    {formatPoints(size)}
                  </option>
                ))}
            </select>
          </>
        )}
      </div>
    </Popover>
  );
}
