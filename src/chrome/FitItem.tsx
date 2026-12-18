// SPDX-License-Identifier: GPL-3.0-or-later
// A part of the toolbar that gives way when the row is too narrow (fit.ts).
// Items that share an id collapse together (Zoom out and Zoom in).
import { createContext, useContext, type ReactNode } from "react";
import styles from "./Toolbar.module.css";

/** The ids of the toolbar items collapsed right now. */
export const CollapsedContext = createContext<ReadonlySet<string>>(new Set());

export function useCollapsed(): ReadonlySet<string> {
  return useContext(CollapsedContext);
}

export function FitItem({
  id,
  priority,
  compact,
  estimate,
  children,
}: {
  id: string;
  priority: number;
  /** Collapses to a narrower form instead of hiding; render it from the argument. */
  compact?: boolean;
  /** For compact items: the narrow width until it has been measured. */
  estimate?: number;
  children: ReactNode | ((collapsed: boolean) => ReactNode);
}) {
  const collapsed = useCollapsed().has(id);
  return (
    <span
      className={styles.fit}
      data-fit={id}
      data-fit-priority={priority}
      data-fit-collapse={compact ? "compact" : undefined}
      data-fit-estimate={estimate}
      data-fit-collapsed={collapsed ? "" : undefined}
      hidden={collapsed && !compact}
    >
      {typeof children === "function" ? children(collapsed) : children}
    </span>
  );
}
