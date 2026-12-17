// SPDX-License-Identifier: GPL-3.0-or-later
// The annotation context menu (DESIGN.md 2.11: Edit / Open note, Color,
// Properties, Delete) and opening an annotation for editing.
import type { MenuEntry } from "../components/Menu";
import { existingPageEdits } from "../document/pageEdits";
import type { Annotation, DocumentInfo } from "../lib/api/types";
import { useViews } from "../stores/views";
import type { Rotation } from "../viewer/layout";
import { changeAnnotation, flattenOne, removeAnnotation } from "./actions";
import { clientToPage, hitAnnotation } from "./hit";
import { useAnnotate } from "./store";
import { DEFAULT_STYLES, hexToColor, sameColor, toolForAnnotation, TOOLS } from "./tools";

/** Opens an annotation's text (note, comment, text box) or its properties. */
export function openAnnotation(tabId: string, page: number, annotation: Annotation, what: "edit" | "properties") {
  const store = useAnnotate.getState();
  if (what === "edit" && annotation.subtype === "FreeText" && annotation.editable.contents) {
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
  const canStyle = canEdit && annotation.editable.restyle;
  const tool = toolForAnnotation(annotation);
  const palette = tool ? TOOLS[tool].palette : [];
  const items: MenuEntry[] = [];
  if (annotation.subtype !== "Stamp") {
    items.push({
      id: "edit",
      label: editLabel(annotation),
      disabled: !canEdit || !annotation.editable.contents,
      title: annotation.lockedReason,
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
        checked: sameColor(annotation.color ?? DEFAULT_STYLES.note.color, color),
        disabled: !canStyle,
        title: annotation.lockedReason,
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
      title: !canEdit ? annotation.lockedReason : "This document does not allow flattening.",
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
      title: annotation.lockedReason,
      onSelect: () => void removeAnnotation(docId, page, annotation.id, tabId),
    },
  );
  return items;
}

/**
 * The annotation under a client point on a mounted page, from the page's
 * loaded list: the Read-mode canvas menu offers its items (DESIGN.md 2.11).
 */
export function annotationAt(
  doc: Pick<DocumentInfo, "docId" | "pages">,
  pageElement: HTMLElement,
  pageIndex: number,
  client: { x: number; y: number },
  rotation: Rotation,
): Annotation | undefined {
  const list = existingPageEdits(doc.docId)?.annotations.get(pageIndex);
  const page = doc.pages[pageIndex];
  if (!list?.length || !page || page.width <= 0) return undefined;
  const box = pageElement.getBoundingClientRect();
  const quarter = rotation === 90 || rotation === 270;
  const scale = (quarter ? box.height : box.width) / page.width;
  return hitAnnotation(list, clientToPage(pageElement, client.x, client.y, rotation, scale));
}
