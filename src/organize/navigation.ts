// SPDX-License-Identifier: GPL-3.0-or-later
// Leaving the Organize grid for a page: Enter or a double-click opens it in
// Read mode at its top.
import { setMode } from "../annotate/mode";
import { useViews } from "../stores/views";

export function goToPage(tabId: string, index: number) {
  // Without an anchor the viewer opens at the top of `page`.
  useViews.getState().patch(tabId, { page: index, anchor: undefined });
  setMode(tabId, "read");
}
