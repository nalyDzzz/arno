// SPDX-License-Identifier: GPL-3.0-or-later
// Clickable link areas over a page (DESIGN.md 2.7): pointer cursor, a
// tooltip with the target, keyboard reachable.
import { memo, useContext } from "react";
import { openContextMenu } from "../components/ContextMenu";
import type { MenuEntry } from "../components/Menu";
import { externalUrl } from "../lib/api/links";
import type { PageLink } from "../lib/api/types";
import { showToast } from "../stores/toasts";
import { LayerContext, type LayerActions } from "./layerContext";
import { rectStyle } from "./textLayout";
import styles from "./PageLayers.module.css";

/** Pointer travel, in CSS pixels, that makes a press on a link a drag. */
const DRAG_DISTANCE = 4;
let pressedAt: { x: number; y: number } | null = null;

export const LinkLayer = memo(function LinkLayer({ links }: { links: PageLink[] }) {
  const actions = useContext(LayerContext);
  if (!actions) return null;
  return (
    <div className={styles.links}>
      {links.map((link, index) => {
        const label = actions.describeLink(link);
        const style = rectStyle(link.rect);
        return (
          <div
            key={index}
            role="link"
            tabIndex={0}
            aria-label={label}
            data-link={index}
            className={styles.link}
            style={style}
            onPointerDown={(event) => {
              pressedAt = { x: event.clientX, y: event.clientY };
            }}
            onClick={(event) => {
              event.preventDefault();
              // A drag that started on the link selected text instead. Clicks
              // from the keyboard or the hand tool (detail 0) always count.
              const moved =
                event.detail > 0 &&
                pressedAt !== null &&
                Math.hypot(event.clientX - pressedAt.x, event.clientY - pressedAt.y) > DRAG_DISTANCE;
              pressedAt = null;
              if (!moved) actions.activateLink(link);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                actions.activateLink(link);
              }
            }}
            onContextMenu={(event) => {
              actions.hoverLink(null);
              openContextMenu(event, "Link", linkMenu(link, label, actions));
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

/** Link: Open link / Go to page N, and Copy link address for web and email links. */
function linkMenu(link: PageLink, label: string, actions: LayerActions): MenuEntry[] {
  if (link.dest) return [{ id: "go", label, onSelect: () => actions.activateLink(link) }];
  const url = link.uri ? externalUrl(link.uri) : null;
  return [
    { id: "open", label: "Open link", disabled: !url, onSelect: () => actions.activateLink(link) },
    {
      id: "copy",
      label: url?.startsWith("mailto:") ? "Copy email address" : "Copy link address",
      disabled: !url,
      onSelect: () =>
        void navigator.clipboard.writeText(url!.startsWith("mailto:") ? url!.slice(7) : url!).then(
          () => showToast({ kind: "success", text: "Link address copied" }),
          () => showToast({ kind: "error", text: "Recto couldn't copy the link." }),
        ),
    },
  ];
}
