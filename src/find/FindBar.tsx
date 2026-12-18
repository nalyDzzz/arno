// SPDX-License-Identifier: GPL-3.0-or-later
// The floating find bar over the canvas's top-right corner (DESIGN.md 2.5).
// It covers the page margin rather than pushing the pages down.
import {
  CaseSensitive,
  ChevronDown,
  ChevronUp,
  Search,
  WholeWord,
  X,
} from "lucide-react";
import { useEffect, useRef, type KeyboardEvent } from "react";
import { focusQuietly } from "../app/focus";
import { Icon, IconButton, cx } from "../components/controls";
import { announcement, countLabel } from "./findState";
import {
  CLOSED_FIND,
  closeFind,
  refreshFind,
  setFindOptions,
  setFindQuery,
  stepFind,
  useFind,
} from "./findSession";
import { selectCurrentHit } from "./selectHit";
import styles from "./FindBar.module.css";

const focusHandled = new Map<string, number>();

/** Esc and the close button: back to the canvas, with the current hit selected. */
export function dismissFind(tabId: string) {
  const viewer = document.querySelector<HTMLElement>("[data-viewer]");
  if (viewer) {
    focusQuietly(viewer);
    selectCurrentHit(viewer);
  }
  closeFind(tabId);
}

export function FindBar({ tabId, docId }: { tabId: string; docId: string }) {
  const find = useFind((state) => state.tabs[tabId]) ?? CLOSED_FIND;
  const input = useRef<HTMLInputElement>(null);

  // Focus on request only (Ctrl+F, the toolbar button), not when the bar
  // reappears with its tab.
  useEffect(() => {
    if (!find.open || focusHandled.get(tabId) === find.focusRequest) return;
    focusHandled.set(tabId, find.focusRequest);
    input.current?.focus();
    input.current?.select();
  }, [tabId, find.open, find.focusRequest]);

  useEffect(() => refreshFind(tabId, docId), [tabId, docId]);

  if (!find.open) return null;
  const { results } = find;
  const count = countLabel(results);
  const searching = results.status === "searching";

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.altKey && !event.ctrlKey) {
      event.preventDefault();
      stepFind(tabId, event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismissFind(tabId);
    }
  };

  return (
    <div
      className={cx(styles.bar, count.none && styles.none)}
      role="search"
      aria-label="Find in document"
      data-region="find"
    >
      <span className={styles.icon}>
        <Icon icon={Search} />
      </span>
      <input
        ref={input}
        className={styles.input}
        value={find.query}
        placeholder="Find in document"
        aria-label="Find in document"
        aria-invalid={count.none || undefined}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => setFindQuery(tabId, event.target.value)}
        onKeyDown={onKeyDown}
      />
      <span className={styles.count} aria-hidden="true">
        {count.text}
      </span>
      <span className="visually-hidden" aria-live="polite">
        {announcement(results)}
      </span>
      <IconButton
        small
        icon={CaseSensitive}
        label="Match case"
        pressed={find.matchCase}
        onClick={() => setFindOptions(tabId, { matchCase: !find.matchCase })}
      />
      <IconButton
        small
        icon={WholeWord}
        label="Whole word"
        pressed={find.wholeWord}
        onClick={() => setFindOptions(tabId, { wholeWord: !find.wholeWord })}
      />
      <span className={styles.divider} />
      <IconButton
        small
        icon={ChevronUp}
        label="Previous result"
        tip="Previous  Shift+F3"
        inert={results.hits.length === 0}
        onClick={() => stepFind(tabId, -1)}
      />
      <IconButton
        small
        icon={ChevronDown}
        label="Next result"
        tip="Next  F3"
        inert={results.hits.length === 0}
        onClick={() => stepFind(tabId, 1)}
      />
      <IconButton
        small
        icon={X}
        label="Close find"
        tip="Close  Esc"
        tipAlign="end"
        onClick={() => dismissFind(tabId)}
      />
      {(searching || results.progress !== null) && (
        <span className={styles.track}>
          <span
            className={cx(
              styles.progress,
              results.progress === null && styles.indeterminate,
              !searching && styles.finished,
            )}
            style={
              results.progress === null
                ? undefined
                : { transform: `scaleX(${results.progress})` }
            }
          />
        </span>
      )}
    </div>
  );
}
