// SPDX-License-Identifier: GPL-3.0-or-later
// Context menus (DESIGN.md 2.11): one at a time, opened at the pointer, or at
// the focused element for Shift+F10 and the Menu key. Focus goes back to
// where it was when the menu closes.
import { create } from "zustand";
import { Menu, type MenuEntry, type MenuPoint } from "./Menu";

interface OpenMenu {
  point: MenuPoint;
  label: string;
  items: MenuEntry[];
  returnFocus: HTMLElement | null;
}

const useContextMenu = create<{ menu: OpenMenu | null }>()(() => ({ menu: null }));

/** Opens a context menu for a `contextmenu` event. */
export function openContextMenu(
  event: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
  label: string,
  items: MenuEntry[],
) {
  event.preventDefault();
  event.stopPropagation();
  if (items.length === 0) return;
  const active = document.activeElement;
  useContextMenu.setState({
    menu: {
      point: { x: event.clientX, y: event.clientY },
      label,
      items,
      returnFocus: active instanceof HTMLElement && active !== document.body ? active : null,
    },
  });
}

/** True while a context menu is open (the quick-annotate bar steps aside). */
export function useContextMenuOpen() {
  return useContextMenu((state) => state.menu !== null);
}

export function ContextMenuHost() {
  const menu = useContextMenu((state) => state.menu);
  if (!menu) return null;
  return (
    <Menu
      anchor={menu.point}
      label={menu.label}
      items={menu.items}
      onClose={() => {
        useContextMenu.setState({ menu: null });
        // Before the chosen item runs, so an item that moves focus wins.
        menu.returnFocus?.focus({ preventScroll: true });
      }}
    />
  );
}

/** Text fields keep the system menu (cut, copy, paste); nothing else shows it. */
export function suppressSystemContextMenu(event: MouseEvent) {
  const target = event.target;
  if (target instanceof Element && target.closest("input, textarea, [contenteditable='true']")) return;
  event.preventDefault();
}
