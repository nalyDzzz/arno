// SPDX-License-Identifier: GPL-3.0-or-later
// Annotate mode tools (DESIGN.md 2.3): Highlight (split, with colors),
// Underline (split, with squiggly), Strikeout, Note, Pen, Shapes (split),
// Text box, Signature (split, with saved signatures), then the options of the
// active tool or the selected annotation, then Undo and Redo.
import { ChevronDown, Redo2, Undo2 } from "lucide-react";
import { useRef, useState } from "react";
import { Divider, IconButton, cx } from "../components/controls";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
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
import { Swatches } from "./Swatches";
import {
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
import { DEFAULT_STYLES } from "./tools";
import styles from "./AnnotateToolbar.module.css";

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

export function AnnotateToolbar({ tabId, doc }: { tabId: string; doc: DocumentInfo }) {
  const tab = useTabAnnotate(tabId);
  const styleMap = useAnnotate((state) => state.styles);
  const locked = useAnnotate((state) => state.locked);
  const signatures = useSignatures((state) => state.items);
  const signatureId = useAnnotate((state) => state.signatureId);
  const edit = useEdits((state) => state.docs[doc.docId]);
  const [shape, setShape] = useState<ShapeTool>("rectangle");
  const [underline, setUnderline] = useState<"underline" | "squiggly">("underline");
  const selection = useSelectedAnnotation(tabId, doc);
  const disabled = !doc.permissions.annotate || doc.needsRepair;
  const choose = (tool: AnnotTool) => void chooseTool(tabId, doc.docId, tool);
  const shownShape: ShapeTool = (["rectangle", "ellipse", "line", "arrow"] as const).includes(tab.tool as ShapeTool)
    ? (tab.tool as ShapeTool)
    : shape;
  const shownUnderline = tab.tool === "squiggly" || tab.tool === "underline" ? tab.tool : underline;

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
  const signatureItems: MenuEntry[] = [
    ...signatures.map(
      (signature): MenuEntry => ({
        id: signature.id,
        label: `${signatureName(signature, signatures)}${signature.temporary ? " (this session)" : ""}`,
        image: signature.dataUrl,
        radio: true,
        checked: signature.id === (signatureId ?? signatures[0]?.id),
        onSelect: () => {
          useAnnotate.getState().setSignature(signature.id);
          if (tab.tool !== "signature") choose("signature");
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

  // Options: the selected annotation's when there is one, else the tool's.
  const selectedTool = selection ? toolForAnnotation(selection) : null;
  const optionsTool: StyledTool | null = selection
    ? selectedTool
    : tab.tool !== "select" && tab.tool !== "signature"
      ? tab.tool
      : null;
  const editable =
    !disabled && (!selection || (!selection.readOnly && !locked[`${doc.docId}|${selection.id}`]));
  // Why the selection's style can't change, for the options' tooltips and clicks.
  const lockReason =
    !disabled && selection && !editable
      ? selection.readOnly
        ? "This annotation is locked in the file, so Recto can't change its style."
        : "This annotation was made in another app, so Recto can't restyle it."
      : undefined;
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
      <SplitTool
        tool="highlight"
        active={tab.tool}
        disabled={disabled}
        onChoose={choose}
        colorBar={colorCss(highlightColor)}
        menuLabel="Highlight color"
        items={highlightItems}
      />
      <SplitTool
        tool={shownUnderline}
        active={tab.tool}
        disabled={disabled}
        onChoose={choose}
        menuLabel="Underline styles"
        items={[variant("underline", () => setUnderline("underline")), variant("squiggly", () => setUnderline("squiggly"))]}
      />
      <ToolButton tool="strikeout" active={tab.tool} disabled={disabled} onChoose={choose} />
      <ToolButton tool="note" active={tab.tool} disabled={disabled} onChoose={choose} />
      <ToolButton tool="pen" active={tab.tool} disabled={disabled} onChoose={choose} />
      <SplitTool
        tool={shownShape}
        active={tab.tool}
        disabled={disabled}
        onChoose={choose}
        menuLabel="More shapes"
        items={(["rectangle", "ellipse", "line", "arrow"] as const).map((tool) => variant(tool, () => setShape(tool)))}
      />
      <ToolButton tool="textbox" active={tab.tool} disabled={disabled} onChoose={choose} />
      <SplitTool
        tool="signature"
        active={tab.tool}
        disabled={disabled}
        onChoose={choose}
        menuLabel="Signatures"
        items={signatureItems}
      />
      {optionsTool && current && (
        <>
          <Divider />
          <ToolOptions
            tool={optionsTool}
            style={current}
            disabled={!editable}
            lockReason={lockReason}
            onChange={applyStyle}
            forSelection={Boolean(selection)}
          />
        </>
      )}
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
    </div>
  );
}

/** Says why a locked option can't change, instead of doing nothing. */
function explainLock(reason: string | undefined) {
  if (reason) showToast({ kind: "info", key: "style-locked", text: reason });
}

function ToolOptions({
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
  const colorMenu = useMenu();
  const styleMenu = useMenu();
  const colorButton = useRef<HTMLButtonElement>(null);
  const what = forSelection ? "Selected annotation" : info.label;
  const color = style.color;
  const opacity = style.opacity ?? 1;
  // Width, opacity and font size share one menu, so the toolbar fits.
  const styleItems: MenuEntry[] = [];
  const shown: string[] = [];
  if (info.options.includes("strokeWidth")) {
    shown.push(formatPoints(style.strokeWidth ?? 1));
    styleItems.push(
      { type: "header", id: "width", label: "Line width" },
      ...STROKE_WIDTHS.map(
        (width): MenuEntry => ({
          id: `w${width}`,
          label: formatPoints(width),
          radio: true,
          checked: Math.abs(width - (style.strokeWidth ?? 1)) < 0.01,
          onSelect: () => onChange({ strokeWidth: width }),
        }),
      ),
    );
  }
  if (info.options.includes("fontSize")) {
    shown.push(formatPoints(style.fontSize ?? 12));
    styleItems.push(
      { type: "header", id: "size", label: "Font size" },
      ...FONT_SIZES.map(
        (size): MenuEntry => ({
          id: `f${size}`,
          label: formatPoints(size),
          radio: true,
          checked: size === style.fontSize,
          onSelect: () => onChange({ fontSize: size }),
        }),
      ),
    );
  }
  if (info.options.includes("opacity")) {
    if (shown.length === 0 || opacity < 1) shown.push(`${Math.round(opacity * 100)}%`);
    styleItems.push(
      { type: "header", id: "opacity", label: "Opacity" },
      ...OPACITIES.map(
        (value): MenuEntry => ({
          id: `o${value}`,
          label: `${Math.round(value * 100)}%`,
          radio: true,
          checked: Math.abs(value - opacity) < 0.01,
          onSelect: () => onChange({ opacity: value }),
        }),
      ),
    );
  }
  const styleValue = shown.join(", ");
  return (
    <div className={styles.options} role="group" aria-label={`${what} options`}>
      {info.options.includes("color") && color && (
        <>
          <div
            className={styles.wideSwatches}
            data-tip={lockReason}
            onClickCapture={() => disabled && explainLock(lockReason)}
          >
            <Swatches label={`${what} color`} palette={info.palette} value={color} disabled={disabled} small onChange={(c) => onChange({ color: c })} />
          </div>
          <button
            ref={colorButton}
            type="button"
            className={styles.colorButton}
            aria-label={`${what} color: ${colorName(color)}`}
            aria-description={lockReason}
            data-tip={lockReason ?? `Color: ${colorName(color)}`}
            aria-haspopup="menu"
            aria-disabled={disabled || undefined}
            onClick={(event) => (disabled ? explainLock(lockReason) : colorMenu.toggle(event.currentTarget))}
          >
            <i style={{ background: colorCss(color) }} />
          </button>
          {colorMenu.anchor && (
            <Menu
              anchor={colorMenu.anchor}
              label="Color"
              onClose={colorMenu.close}
              items={info.palette.map((swatch) => ({
                id: swatch.hex,
                label: swatch.name,
                swatch: swatch.hex,
                radio: true,
                checked: sameColor(hexToColor(swatch.hex), color),
                onSelect: () => onChange({ color: hexToColor(swatch.hex) }),
              }))}
            />
          )}
        </>
      )}
      {styleItems.length > 0 && (
        <OptionButton
          label={`${what} style`}
          value={styleValue}
          disabled={disabled}
          lockReason={lockReason}
          menu={styleMenu}
          items={styleItems}
        />
      )}
    </div>
  );
}

function OptionButton({
  label,
  value,
  disabled,
  lockReason,
  menu,
  items,
}: {
  label: string;
  value: string;
  disabled: boolean;
  lockReason?: string;
  menu: ReturnType<typeof useMenu>;
  items: MenuEntry[];
}) {
  return (
    <>
      <button
        type="button"
        className={styles.optionButton}
        aria-label={`${label}: ${value}`}
        aria-description={lockReason}
        data-tip={lockReason ?? label}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu.anchor)}
        aria-disabled={disabled || undefined}
        onClick={(event) => (disabled ? explainLock(lockReason) : menu.toggle(event.currentTarget))}
      >
        <span>{value}</span>
        <ChevronDown size={14} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />
      </button>
      {menu.anchor && <Menu anchor={menu.anchor} label={label} items={items} startOnChecked onClose={menu.close} />}
    </>
  );
}
