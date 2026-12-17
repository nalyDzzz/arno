// SPDX-License-Identifier: GPL-3.0-or-later
// After the page list changed, the reader's place follows its page: the
// current page and scroll anchor, back and forward history, the selected
// annotation or note being typed, pages known to be broken, the last page in
// the recent list. Find searches again, since its hits name old indices.
import { annotateFor, useAnnotate } from "../annotate/store";
import { restartFind } from "../find/findSession";
import { useRecents } from "../stores/recents";
import { useTabs, type DocTab } from "../stores/tabs";
import { useViews } from "../stores/views";
import { useBrokenPages } from "../viewer/brokenPages";
import { historyFor } from "../viewer/history";
import { followPage, newIndexOf, remapAnchor, type PageListChange } from "./pageList";
import { onPageListChange } from "./pageListEvents";

/** The new state of one tab's view, history and annotate selection. */
function followInTab(tab: DocTab, change: PageListChange) {
  const views = useViews.getState();
  const view = views.views[tab.id];
  if (view) {
    const page = followPage(change, view.page);
    views.patch(tab.id, {
      page,
      anchor: view.anchor ? remapAnchor(change, view.anchor) : undefined,
    });
    useRecents.getState().setView(tab.path, { lastPage: page });
  }
  historyFor(tab.id).remap((location) => ({ ...location, anchor: remapAnchor(change, location.anchor) }));

  const annotate = annotateFor(tab.id);
  const store = useAnnotate.getState();
  if (annotate.selected) {
    const page = newIndexOf(change, annotate.selected.page);
    store.select(tab.id, page === undefined ? null : { ...annotate.selected, page }, annotate.properties);
  }
  if (annotate.editing) {
    const page = newIndexOf(change, annotate.editing.page);
    store.setEditing(tab.id, page === undefined ? null : { ...annotate.editing, page });
  }
  restartFind(tab.id);
}

export function followPageLists() {
  return onPageListChange(({ docId, change }) => {
    for (const tab of useTabs.getState().tabs) {
      if (tab.kind === "doc" && tab.doc?.docId === docId) followInTab(tab, change);
    }
    const broken = useBrokenPages.getState().byDoc[docId];
    if (broken?.length) {
      const moved = broken.map((index) => newIndexOf(change, index)).filter((index) => index !== undefined);
      useBrokenPages.setState((state) => ({ byDoc: { ...state.byDoc, [docId]: moved } }));
    }
  });
}
