// SPDX-License-Identifier: GPL-3.0-or-later
// Find hits on one page (DESIGN.md 2.5): every hit in the hit color, the
// current one stronger and outlined. Drawn under the text layer and outside
// the Dark pages filter, so they keep their true colors.
import { memo } from "react";
import { cx } from "../components/controls";
import { useFind } from "../find/findSession";
import { currentHit } from "../find/findState";
import { rectStyle } from "./textLayout";
import styles from "./PageLayers.module.css";

export const FindHits = memo(function FindHits({
  tabId,
  pageIndex,
}: {
  tabId: string;
  pageIndex: number;
}) {
  const hits = useFind((state) =>
    state.tabs[tabId]?.results.byPage.get(pageIndex),
  );
  const current = useFind((state) => {
    const results = state.tabs[tabId]?.results;
    const hit = results && currentHit(results);
    return hit?.pageIndex === pageIndex ? hit : undefined;
  });
  if (!hits) return null;
  return (
    <div className={styles.hits} aria-hidden="true">
      {hits.map((hit, index) =>
        hit.rects.map((rect, part) => (
          <div
            key={`${index}.${part}`}
            className={cx(styles.hit, hit === current && styles.current)}
            data-find-current={hit === current || undefined}
            style={rectStyle(rect)}
          />
        )),
      )}
    </div>
  );
});
