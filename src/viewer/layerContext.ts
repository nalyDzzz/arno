// SPDX-License-Identifier: GPL-3.0-or-later
// What page overlays can ask of the viewer that holds them.
import { createContext } from "react";
import type { PageLink } from "../lib/api/types";

export interface LayerActions {
  tabId: string;
  /** Follows a link: internal ones jump, external ones ask first. */
  activateLink(link: PageLink): void;
  /** Shows (or hides, with null) the link tooltip under an element. */
  hoverLink(link: PageLink | null, element?: HTMLElement): void;
  /** Tooltip and accessible name for a link. */
  describeLink(link: PageLink): string;
}

export const LayerContext = createContext<LayerActions | null>(null);
