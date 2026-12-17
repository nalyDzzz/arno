// SPDX-License-Identifier: GPL-3.0-or-later
// Properties of the selected annotation: color, opacity, stroke width, font
// size and comment, applied as they change. Locked and read-only
// annotations say why instead of offering controls that would fail.
import { useState } from "react";
import { Button, Segmented } from "../components/controls";
import { Popover } from "../components/Popover";
import type { Annotation, AnnotationPatch, DocumentInfo } from "../lib/api/types";
import { changeAnnotation, flattenOne, removeAnnotation } from "./actions";
import { formatPdfDate } from "./dates";
import { Swatches } from "./Swatches";
import { useAnnotate } from "./store";
import { DEFAULT_STYLES, annotationKind, FONT_SIZES, OPACITIES, STROKE_WIDTHS, toolForAnnotation, TOOLS } from "./tools";
import styles from "./Annotate.module.css";

export function formatPoints(value: number) {
  return `${Number.isInteger(value) ? value : value.toFixed(1)} pt`;
}

export function PropertiesPopover({
  tabId,
  doc,
  pageIndex,
  annotation,
  anchor,
}: {
  tabId: string;
  doc: Pick<DocumentInfo, "docId" | "permissions" | "needsRepair">;
  pageIndex: number;
  annotation: Annotation;
  anchor: () => DOMRect | null;
}) {
  const docId = doc.docId;
  const tool = toolForAnnotation(annotation);
  const info = tool ? TOOLS[tool] : null;
  const canEdit = doc.permissions.annotate && !doc.needsRepair && !annotation.readOnly;
  const canStyle = canEdit && annotation.editable.restyle;
  const canComment = canEdit && annotation.editable.contents;
  const lock = annotation.lockedReason;
  const [comment, setComment] = useState(annotation.contents);
  const close = () => useAnnotate.getState().setProperties(tabId, false);

  const apply = (patch: AnnotationPatch) => {
    if (tool) {
      const { color, opacity, strokeWidth, fontSize } = patch;
      useAnnotate.getState().setStyle(tool, {
        ...(color && { color }),
        ...(opacity !== undefined && { opacity }),
        ...(strokeWidth !== undefined && { strokeWidth }),
        ...(fontSize !== undefined && { fontSize }),
      });
    }
    void changeAnnotation(docId, pageIndex, annotation.id, patch);
  };

  const saveComment = () => {
    const value = comment.replace(/\s+$/, "");
    if (value !== annotation.contents && canComment) void changeAnnotation(docId, pageIndex, annotation.id, { contents: value });
  };

  const options = info?.options ?? [];
  const opacity = annotation.opacity ?? 1;
  const nearestOpacity = OPACITIES.reduce((best, value) => (Math.abs(value - opacity) < Math.abs(best - opacity) ? value : best));

  return (
    <Popover
      anchor={anchor}
      label={`${annotationKind(annotation)} properties`}
      className={styles.properties}
      onClose={() => {
        saveComment();
        close();
      }}
    >
      <div className={styles.popoverHeader}>
        <span className={styles.popoverTitle}>{annotationKind(annotation)}</span>
        {annotation.author && <span className={styles.meta}>{annotation.author}</span>}
        {annotation.modified && <span className={styles.meta}>{formatPdfDate(annotation.modified)}</span>}
      </div>
      {lock && <p className={styles.lock}>{lock}</p>}
      <div className={styles.propertyGrid} title={lock}>
        {options.includes("color") && info && (
          <>
            <span className={styles.propertyLabel}>Color</span>
            <Swatches
              label="Color"
              palette={info.palette}
              value={annotation.color ?? DEFAULT_STYLES.note.color}
              disabled={!canStyle}
              disabledReason={lock}
              onChange={(color) => apply({ color })}
            />
          </>
        )}
        {options.includes("opacity") && (
          <>
            <span className={styles.propertyLabel}>Opacity</span>
            <Segmented
              label="Opacity"
              className={styles.compactSegmented}
              items={OPACITIES.map((value) => ({
                value: String(value),
                label: `${Math.round(value * 100)}%`,
                disabled: !canStyle,
              }))}
              value={String(nearestOpacity)}
              onChange={(value) => canStyle && apply({ opacity: Number(value) })}
            />
          </>
        )}
        {options.includes("strokeWidth") && (
          <>
            <label className={styles.propertyLabel} htmlFor={`stroke-${annotation.id}`}>
              Line width
            </label>
            <select
              id={`stroke-${annotation.id}`}
              className={styles.select}
              disabled={!canStyle}
              value={String(STROKE_WIDTHS.find((w) => Math.abs(w - (annotation.strokeWidth ?? 1)) < 0.01) ?? annotation.strokeWidth ?? 1)}
              onChange={(event) => apply({ strokeWidth: Number(event.target.value) })}
            >
              {[...new Set([...STROKE_WIDTHS, annotation.strokeWidth ?? 1])]
                .sort((a, b) => a - b)
                .map((width) => (
                  <option key={width} value={String(width)}>
                    {formatPoints(width)}
                  </option>
                ))}
            </select>
          </>
        )}
        {options.includes("fontSize") && (
          <>
            <label className={styles.propertyLabel} htmlFor={`font-${annotation.id}`}>
              Font size
            </label>
            <select
              id={`font-${annotation.id}`}
              className={styles.select}
              disabled={!canStyle}
              value={String(annotation.fontSize ?? 12)}
              onChange={(event) => apply({ fontSize: Number(event.target.value) })}
            >
              {[...new Set([...FONT_SIZES, annotation.fontSize ?? 12])]
                .sort((a, b) => a - b)
                .map((size) => (
                  <option key={size} value={String(size)}>
                    {formatPoints(size)}
                  </option>
                ))}
            </select>
          </>
        )}
        {annotation.subtype !== "FreeText" && (
          <>
            <label className={styles.propertyLabel} htmlFor={`comment-${annotation.id}`}>
              Comment
            </label>
            <textarea
              id={`comment-${annotation.id}`}
              className={styles.commentField}
              rows={3}
              value={comment}
              readOnly={!canComment}
              placeholder={canComment ? "Add a comment" : ""}
              onChange={(event) => setComment(event.target.value)}
              onBlur={saveComment}
            />
          </>
        )}
      </div>
      <div className={styles.popoverFooter}>
        {annotation.subtype === "Stamp" && (
          <Button
            disabled={!canEdit || !doc.permissions.modify}
            data-tip={!canEdit ? lock : !doc.permissions.modify
              ? "This document does not allow flattening."
              : "Paints the signature into the page content. It can't be moved afterwards, except by Undo."}
            onClick={() => void flattenOne(docId, pageIndex, annotation.id, tabId)}
          >
            Flatten into page
          </Button>
        )}
        <span className={styles.footerSpacer} />
        <Button
          variant="subtle"
          className={styles.danger}
          disabled={!canEdit}
          data-tip={!canEdit ? lock : undefined}
          onClick={() => void removeAnnotation(docId, pageIndex, annotation.id, tabId)}
        >
          Delete
        </Button>
        <Button variant="primary" onClick={() => {
          saveComment();
          close();
        }}>
          Done
        </Button>
      </div>
    </Popover>
  );
}
