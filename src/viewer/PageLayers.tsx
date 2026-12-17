// SPDX-License-Identifier: GPL-3.0-or-later
// Everything drawn over one page's bitmap, inside its rotated surface and
// outside the Dark pages filter: find hits, the text layer, links, form
// fields (Read mode) and annotations (targets, handles, previews, editors).
import type { CSSProperties } from "react";
import { AnnotationLayer } from "../annotate/AnnotationLayer";
import { FormLayer } from "../forms/FormLayer";
import { useViews } from "../stores/views";
import type { DocumentInfo } from "../lib/api/types";
import type { Rotation } from "./layout";
import { documentData, usePageData } from "./documentData";
import { FindHits } from "./FindHits";
import { LinkLayer } from "./LinkLayer";
import type { PageOverlayProps } from "./PageView";
import { TextLayer } from "./TextLayer";
import { TEXT_LAYER_FONT } from "./textMeasure";
import styles from "./PageLayers.module.css";

const keys = new WeakMap<object, number>();
let nextKey = 0;
function textKey(text: object) {
  let key = keys.get(text);
  if (key === undefined) keys.set(text, (key = ++nextKey));
  return key;
}

interface PageLayersProps extends PageOverlayProps {
  tabId: string;
  doc: DocumentInfo;
  rotation: Rotation;
}

export function PageLayers({ tabId, doc, rotation, pageIndex, scale, width, height }: PageLayersProps) {
  const data = documentData(doc.docId);
  const text = usePageData(data.text, pageIndex);
  const links = usePageData(data.links, pageIndex);
  const mode = useViews((state) => state.views[tabId]?.mode ?? "read");
  const fillable = doc.hasForm && doc.permissions.fillForms && !doc.needsRepair && mode === "read";
  return (
    <div
      className={styles.layers}
      style={{ "--s": scale, fontFamily: TEXT_LAYER_FONT } as CSSProperties}
    >
      <FindHits tabId={tabId} pageIndex={pageIndex} />
      {/* Keyed by the data, so a refetched page gets fresh spans. */}
      {text && <TextLayer key={textKey(text)} text={text} />}
      {links && links.length > 0 && <LinkLayer links={links} />}
      {fillable && <FormLayer tabId={tabId} doc={doc} pageIndex={pageIndex} />}
      <AnnotationLayer
        tabId={tabId}
        doc={doc}
        pageIndex={pageIndex}
        width={width}
        height={height}
        scale={scale}
        rotation={rotation}
      />
    </div>
  );
}
