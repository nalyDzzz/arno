// SPDX-License-Identifier: GPL-3.0-or-later
// Everything drawn over one page's bitmap, inside its rotated surface and
// outside the Dark pages filter: find hits, the text layer and links.
import type { CSSProperties } from "react";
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
  docId: string;
}

export function PageLayers({ tabId, docId, pageIndex, scale }: PageLayersProps) {
  const data = documentData(docId);
  const text = usePageData(data.text, pageIndex);
  const links = usePageData(data.links, pageIndex);
  return (
    <div
      className={styles.layers}
      style={{ "--s": scale, fontFamily: TEXT_LAYER_FONT } as CSSProperties}
    >
      <FindHits tabId={tabId} pageIndex={pageIndex} />
      {/* Keyed by the data, so a refetched page gets fresh spans. */}
      {text && <TextLayer key={textKey(text)} text={text} />}
      {links && links.length > 0 && <LinkLayer links={links} />}
    </div>
  );
}
