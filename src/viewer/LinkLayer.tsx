// SPDX-License-Identifier: GPL-3.0-or-later
// Clickable link areas over a page (DESIGN.md 2.7): pointer cursor, a
// tooltip with the target, keyboard reachable.
import { memo, useContext, type CSSProperties } from "react";
import type { PageLink } from "../lib/api/types";
import { LayerContext } from "./layerContext";
import styles from "./PageLayers.module.css";

const px = (points: number) => `calc(var(--s) * ${Math.round(points * 1000) / 1000}px)`;

export const LinkLayer = memo(function LinkLayer({ links }: { links: PageLink[] }) {
  const actions = useContext(LayerContext);
  if (!actions) return null;
  return (
    <div className={styles.links}>
      {links.map((link, index) => {
        const label = actions.describeLink(link);
        const style: CSSProperties = {
          left: px(link.rect.x),
          top: px(link.rect.y),
          width: px(link.rect.width),
          height: px(link.rect.height),
        };
        return (
          <div
            key={index}
            role="link"
            tabIndex={0}
            aria-label={label}
            data-link={index}
            className={styles.link}
            style={style}
            onClick={(event) => {
              event.preventDefault();
              actions.activateLink(link);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                actions.activateLink(link);
              }
            }}
            onPointerEnter={(event) => actions.hoverLink(link, event.currentTarget)}
            onPointerLeave={() => actions.hoverLink(null)}
            onFocus={(event) => actions.hoverLink(link, event.currentTarget)}
            onBlur={() => actions.hoverLink(null)}
          />
        );
      })}
    </div>
  );
});
