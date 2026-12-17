// SPDX-License-Identifier: GPL-3.0-or-later
// Custom title bar (DESIGN.md 2.1, 2.2): document tabs, a new-tab button, the
// drag area and Windows caption buttons. The maximize button sits under a
// native overlay that gives Windows 11 Snap Layouts; it reports pointer events
// back so the button can still show hover and press.
import { CircleAlert, Plus, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Icon, IconButton, Spinner, cx } from "../components/controls";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onMaximizeButton,
  onWindowFocusChanged,
  onWindowResized,
  toggleMaximizeWindow,
} from "../lib/api/window";
import { showInFolder } from "../lib/api/files";
import { splitForMiddleEllipsis } from "../lib/paths";
import { useTabs, type Tab } from "../stores/tabs";
import { useEdits } from "../stores/edits";
import { requestCloseTab, requestCloseTabs } from "../document/closing";
import styles from "./TitleBar.module.css";

const GLYPH = { minimize: "\uE921", maximize: "\uE922", restore: "\uE923", close: "\uE8BB" };

function tabLabel(tab: Tab) {
  return tab.kind === "start" ? "Start" : tab.title;
}

function TabItem({
  tab,
  selected,
  focusable,
  onContextMenu,
}: {
  tab: Tab;
  selected: boolean;
  focusable: boolean;
  onContextMenu: (event: MouseEvent, tab: Tab) => void;
}) {
  const { activate } = useTabs.getState();
  const label = tabLabel(tab);
  const [head, tail] = splitForMiddleEllipsis(label);
  const opening = tab.kind === "doc" && (tab.status === "opening" || tab.unlocking);
  const failed = tab.kind === "doc" && tab.status === "error";
  const docId = tab.kind === "doc" ? tab.doc?.docId : undefined;
  const dirty = useEdits((state) => Boolean(docId && state.docs[docId]?.dirty));
  const recovered = tab.kind === "doc" && Boolean(tab.recovered);
  const unsaved = dirty || recovered;
  const name = failed
    ? `${label}, could not open`
    : recovered
      ? `${label}, recovered copy, not saved`
      : dirty
        ? `${label}, unsaved changes`
        : label;
  return (
    <div
      role="tab"
      aria-selected={selected}
      aria-label={name}
      tabIndex={focusable ? 0 : -1}
      data-tab-id={tab.id}
      className={styles.tab}
      title={tab.kind === "doc" ? tab.path : undefined}
      onMouseDown={(event) => {
        if (event.button === 0) activate(tab.id);
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={(event) => {
        if (event.button === 1) requestCloseTab(tab.id);
      }}
      onContextMenu={(event) => onContextMenu(event, tab)}
    >
      <i className={styles.separator} aria-hidden="true" />
      {opening && <Spinner />}
      {failed && (
        <span className={styles.alert}>
          <Icon icon={CircleAlert} />
        </span>
      )}
      <span className={styles.label}>
        <span className={styles.head}>{head}</span>
        {tail && <span className={styles.tail}>{tail}</span>}
      </span>
      <span
        role="button"
        aria-label={`Close ${label}`}
        className={styles.close}
        data-unsaved={unsaved || undefined}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation();
          requestCloseTab(tab.id);
        }}
      >
        {/* Unsaved: a dot in the close button's place, the close button on hover. */}
        {unsaved && <i className={styles.dirtyDot} aria-hidden="true" />}
        <Icon icon={X} />
      </span>
    </div>
  );
}

function CaptionButtons({ active }: { active: boolean }) {
  const [maximized, setMaximized] = useState(false);
  const [maxState, setMaxState] = useState<"rest" | "hover" | "pressed">("rest");

  useEffect(() => {
    let stopped = false;
    const update = () => void isWindowMaximized().then((value) => !stopped && setMaximized(value));
    update();
    const unlisten = [onWindowResized(update), onMaximizeButton((event) => {
      if (event === "enter" || event === "up") setMaxState("hover");
      else if (event === "down") setMaxState("pressed");
      else if (event === "leave") setMaxState("rest");
      else if (event === "click") void toggleMaximizeWindow();
    })];
    return () => {
      stopped = true;
      unlisten.forEach((promise) => void promise.then((stop) => stop()));
    };
  }, []);

  return (
    <div className={cx(styles.caption, !active && styles.inactive)} role="group" aria-label="Window">
      <button type="button" tabIndex={-1} aria-label="Minimize" onClick={() => void minimizeWindow()}>
        {GLYPH.minimize}
      </button>
      <button
        type="button"
        tabIndex={-1}
        aria-label={maximized ? "Restore" : "Maximize"}
        data-state={maxState}
        onClick={() => void toggleMaximizeWindow()}
      >
        {maximized ? GLYPH.restore : GLYPH.maximize}
      </button>
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close"
        className={styles.closeWindow}
        onClick={() => void closeWindow()}
      >
        {GLYPH.close}
      </button>
    </div>
  );
}

export function TitleBar() {
  const tabs = useTabs((state) => state.tabs);
  const activeId = useTabs((state) => state.activeId);
  const [windowActive, setWindowActive] = useState(true);
  const [focusId, setFocusId] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const menu = useMenu();
  const [menuTab, setMenuTab] = useState<Tab | null>(null);

  useEffect(() => {
    const unlisten = onWindowFocusChanged(setWindowActive);
    return () => void unlisten.then((stop) => stop());
  }, []);

  // Keep the active tab visible when the strip scrolls.
  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-tab-id="${activeId}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeId, tabs.length]);

  const rovingId = focusId && tabs.some((tab) => tab.id === focusId) ? focusId : activeId;

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const index = tabs.findIndex((tab) => tab.id === rovingId);
    let next: number;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else if (event.key === "Delete") {
      event.preventDefault();
      requestCloseTab(rovingId);
      return;
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      useTabs.getState().activate(rovingId);
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
    const target = tabs[next]!;
    setFocusId(target.id);
    useTabs.getState().activate(target.id);
    list.current?.querySelector<HTMLElement>(`[data-tab-id="${target.id}"]`)?.focus();
  };

  const onContextMenu = (event: MouseEvent, tab: Tab) => {
    event.preventDefault();
    setMenuTab(tab);
    menu.open(event.currentTarget as HTMLElement);
  };

  const menuItems = (tab: Tab): MenuEntry[] => {
    const state = useTabs.getState();
    const index = state.tabs.findIndex((t) => t.id === tab.id);
    const items: MenuEntry[] = [
      { id: "close", label: "Close", shortcut: "Ctrl+W", onSelect: () => requestCloseTab(tab.id) },
      {
        id: "others",
        label: "Close other tabs",
        disabled: state.tabs.length < 2,
        onSelect: () => requestCloseTabs(state.tabs.filter((t) => t.id !== tab.id).map((t) => t.id)),
      },
      {
        id: "right",
        label: "Close tabs to the right",
        disabled: index === state.tabs.length - 1,
        onSelect: () => requestCloseTabs(state.tabs.slice(index + 1).map((t) => t.id)),
      },
      { type: "separator", id: "s1" },
      {
        id: "reopen",
        label: "Reopen closed tab",
        shortcut: "Ctrl+Shift+T",
        disabled: state.closed.length === 0,
        onSelect: () => state.reopenClosed(),
      },
    ];
    if (tab.kind === "doc") {
      items.push(
        { id: "copy", label: "Copy path", onSelect: () => void navigator.clipboard.writeText(tab.path) },
        { id: "folder", label: "Show in folder", onSelect: () => void showInFolder(tab.path) },
      );
    }
    return items;
  };

  return (
    <header className={cx(styles.titlebar, !windowActive && styles.inactive)}>
      <div
        ref={list}
        role="tablist"
        aria-label="Open documents"
        className={styles.tabs}
        onKeyDown={onKeyDown}
        onFocus={(event) => {
          const id = (event.target as HTMLElement).dataset.tabId;
          if (id) setFocusId(id);
        }}
      >
        {tabs.map((tab) => (
          <TabItem
            key={tab.id}
            tab={tab}
            selected={tab.id === activeId}
            focusable={tab.id === rovingId}
            onContextMenu={onContextMenu}
          />
        ))}
      </div>
      <IconButton
        icon={Plus}
        small
        label="New tab"
        tip={"New tab  Ctrl+T"}
        className={styles.newTab}
        onClick={() => useTabs.getState().newStartTab()}
      />
      <div className={styles.drag} data-tauri-drag-region />
      <CaptionButtons active={windowActive} />
      {menu.anchor && menuTab && (
        <Menu anchor={menu.anchor} label="Tab" items={menuItems(menuTab)} onClose={menu.close} />
      )}
    </header>
  );
}
