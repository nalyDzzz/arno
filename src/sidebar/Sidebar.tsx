// SPDX-License-Identifier: GPL-3.0-or-later
// Left sidebar (DESIGN.md 2.4): a view switcher and the active panel, with a
// splitter on its right edge. Panels are registered in PANELS; attachments
// slot in there later.
import { LayoutGrid, ListTree, MessageSquare, type LucideIcon } from "lucide-react";
import { useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Segmented, cx } from "../components/controls";
import type { DocumentInfo } from "../lib/api/types";
import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  useSettings,
} from "../stores/settings";
import { useViews, type SidebarView, type ViewState } from "../stores/views";
import { Comments } from "./Comments";
import { Outline } from "./Outline";
import { Thumbnails } from "./Thumbnails";
import styles from "./Sidebar.module.css";

export interface SidebarPanelProps {
  tabId: string;
  doc: DocumentInfo;
  view: ViewState;
}

export interface SidebarPanel {
  id: SidebarView;
  label: string;
  icon: LucideIcon;
  /** Why the panel cannot be shown for this document, if it cannot. */
  unavailable?: (doc: DocumentInfo) => string | undefined;
  render: (props: SidebarPanelProps) => ReactNode;
}

export const PANELS: SidebarPanel[] = [
  {
    id: "thumbnails",
    label: "Thumbnails",
    icon: LayoutGrid,
    render: (props) => <Thumbnails key={props.doc.docId} {...props} />,
  },
  {
    id: "outline",
    label: "Outline",
    icon: ListTree,
    unavailable: (doc) => (doc.hasOutline ? undefined : "This document has no outline"),
    render: (props) => <Outline key={props.doc.docId} {...props} />,
  },
  {
    id: "comments",
    label: "Comments",
    icon: MessageSquare,
    render: (props) => <Comments key={props.doc.docId} {...props} />,
  },
];

export function Sidebar(props: SidebarPanelProps) {
  const { tabId, doc, view } = props;
  const width = useSettings((state) => state.sidebarWidth);
  const patch = useViews((state) => state.patch);
  const available = PANELS.filter((panel) => !panel.unavailable?.(doc));
  const active = available.find((panel) => panel.id === view.sidebarView) ?? available[0]!;

  return (
    <>
      <aside className={styles.sidebar} style={{ width }} aria-label="Sidebar" data-region="sidebar">
        <div className={styles.header}>
          <Segmented<SidebarView>
            label="Sidebar view"
            variant="icons"
            value={active.id}
            onChange={(sidebarView) => patch(tabId, { sidebarView })}
            items={PANELS.map((panel) => {
              const reason = panel.unavailable?.(doc);
              return {
                value: panel.id,
                label: panel.label,
                icon: panel.icon,
                tip: reason ?? panel.label,
                disabled: Boolean(reason),
              };
            })}
          />
          <span className={styles.title}>{active.label}</span>
        </div>
        {active.render(props)}
      </aside>
      <Splitter width={width} />
    </>
  );
}

const KEY_STEP = 8;

function Splitter({ width }: { width: number }) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  const setWidth = useSettings((state) => state.setSidebarWidth);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    drag.current = { x: event.clientX, width };
  };
  const onPointerMove = (event: PointerEvent) => {
    if (!drag.current) return;
    setWidth(drag.current.width + event.clientX - drag.current.x);
  };
  const end = () => {
    drag.current = null;
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step = event.shiftKey ? KEY_STEP * 4 : KEY_STEP;
    const next: Record<string, number> = {
      ArrowLeft: width - step,
      ArrowRight: width + step,
      Home: SIDEBAR_MIN,
      End: SIDEBAR_MAX,
    };
    if (!(event.key in next)) return;
    event.preventDefault();
    event.stopPropagation();
    setWidth(next[event.key]!);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      tabIndex={0}
      className={cx(styles.splitter)}
      style={{ left: width }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => setWidth(SIDEBAR_DEFAULT)}
      onKeyDown={onKeyDown}
    />
  );
}
