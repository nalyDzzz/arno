// SPDX-License-Identifier: GPL-3.0-or-later
// The annotation context menu (DESIGN.md 2.11: Edit / Open note, Color,
// Properties, Delete) and opening an annotation for editing.
import type { MenuEntry } from "../components/Menu";
import type { Annotation, DocumentInfo } from "../lib/api/types";
import { useViews } from "../stores/views";
import { changeAnnotation, flattenOne, removeAnnotation } from "./actions";
import { isLocked, useAnnotate } from "./store";
import { hexToColor, sameColor, toolForAnnotation, TOOLS } from "./tools";

/** Opens an annotation's text (note, comment, text box) or its properties. */
export function openAnnotation(tabId: string, page: number, annotation: Annotation, what: "edit" | "properties") {
  const store = useAnnotate.getState();
  if (what === "edit" && annotation.subtype === "FreeText" && !annotation.readOnly) {
    store.setEditing(tabId, { kind: "textbox", page, at: { x: annotation.rect.x, y: annotation.rect.y }, id: annotation.id });
    return;
  }
  if (what === "edit" && annotation.subtype !== "Stamp") {
    store.setEditing(tabId, {
      kind: "note",
      page,
      at: { x: annotation.rect.x + annotation.rect.width / 2, y: annotation.rect.y },
      id: annotation.id,
    });
    return;
  }
  useViews.getState().patch(tabId, { mode: "annotate" });
  store.setTool(tabId, "select");
  store.select(tabId, { page, id: annotation.id }, true);
}

export function editLabel(annotation: Pick<Annotation, "subtype" | "contents">) {
  if (annotation.subtype === "Text") return "Open note";
  if (annotation.subtype === "FreeText") return "Edit text";
  return annotation.contents ? "Edit comment" : "Add comment";
}

export function annotationMenu(
  tabId: string,
  doc: Pick<DocumentInfo, "docId" | "permissions" | "needsRepair">,
  page: number,
  annotation: Annotation,
): MenuEntry[] {
  const docId = doc.docId;
  const canEdit = doc.permissions.annotate && !doc.needsRepair && !annotation.readOnly;
  const canStyle = canEdit && !isLocked(docId, annotation.id);
  const tool = toolForAnnotation(annotation);
  const palette = tool ? TOOLS[tool].palette : [];
  const items: MenuEntry[] = [];
  if (annotation.subtype !== "Stamp") {
    items.push({
      id: "edit",
      label: editLabel(annotation),
      disabled: annotation.subtype === "FreeText" && !canEdit,
      onSelect: () => openAnnotation(tabId, page, annotation, "edit"),
    });
  }
  if (palette.length > 0) {
    items.push({ type: "header", id: "color", label: "Color" });
    for (const swatch of palette) {
      const color = hexToColor(swatch.hex);
      items.push({
        id: `color-${swatch.hex}`,
        label: swatch.name,
        swatch: swatch.hex,
        radio: true,
        checked: sameColor(annotation.color, color),
        disabled: !canStyle,
        onSelect: () => {
          if (tool) useAnnotate.getState().setStyle(tool, { color });
          void changeAnnotation(docId, page, annotation.id, { color });
        },
      });
    }
  }
  items.push(
    { type: "separator", id: "s1" },
    { id: "properties", label: "Properties", onSelect: () => openAnnotation(tabId, page, annotation, "properties") },
  );
  if (annotation.subtype === "Stamp") {
    items.push({
      id: "flatten",
      label: "Flatten into page",
      disabled: !canEdit || !doc.permissions.modify,
      onSelect: () => void flattenOne(docId, page, annotation.id, tabId),
    });
  }
  items.push(
    { type: "separator", id: "s2" },
    {
      id: "delete",
      label: "Delete",
      shortcut: "Delete",
      danger: true,
      disabled: !canEdit,
      onSelect: () => void removeAnnotation(docId, page, annotation.id, tabId),
    },
  );
  return items;
}

