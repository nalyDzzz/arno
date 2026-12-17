// SPDX-License-Identifier: GPL-3.0-or-later
// Menus and dropdowns (DESIGN.md 2.11): WAI-ARIA menu pattern with arrow keys,
// Home/End, type-ahead, Esc, and focus returned to the button that opened it.
import { Check, type LucideIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Icon, cx } from "./controls";
import styles from "./Menu.module.css";

export type MenuEntry =
  | {
      type?: "item";
      id: string;
      label: string;
      shortcut?: string;
      icon?: LucideIcon;
      disabled?: boolean;
      title?: string;
      /** Checkable item: shows a check when true. */
      checked?: boolean;
      /** Radio item: shows a dot when checked. */
      radio?: boolean;
      danger?: boolean;
      /** A color swatch in the icon column (annotation colors). */
      swatch?: string;
      /** A small picture before the label, on paper white (saved signatures). */
      image?: string;
      onSelect: () => void;
    }
  | { type: "separator"; id: string }
  | { type: "header"; id: string; label: string };

/** A point in client coordinates: a context menu opens there. */
export interface MenuPoint {
  x: number;
  y: number;
}

interface MenuProps {
  /** The button the menu drops from, or the point a context menu opens at. */
  anchor: HTMLElement | MenuPoint;
  items: MenuEntry[];
  label: string;
  align?: "start" | "end";
  /** Start on the checked item, as a dropdown of choices does (zoom). */
  startOnChecked?: boolean;
  onClose: (reason: "select" | "dismiss") => void;
}

export function Menu({ anchor, items, label, align = "start", startOnChecked, onClose }: MenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const actionable = items.filter(
    (item): item is Extract<MenuEntry, { onSelect: () => void }> =>
      item.type !== "separator" && item.type !== "header",
  );
  const initial = startOnChecked
    ? Math.max(
        0,
        actionable.findIndex((item) => item.checked && !item.disabled),
      )
    : 0;
  const [active, setActive] = useState(() =>
    actionable[initial]?.disabled ? actionable.findIndex((item) => !item.disabled) : initial,
  );

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    let left: number;
    let top: number;
    if (anchor instanceof HTMLElement) {
      const anchorRect = anchor.getBoundingClientRect();
      left = align === "end" ? anchorRect.right - width : anchorRect.left;
      top = anchorRect.bottom + 4;
      if (top + height > window.innerHeight - 4) top = anchorRect.top - height - 4;
    } else {
      // Context menu: down and right of the point, flipped where it would not fit.
      left = anchor.x + width > window.innerWidth - 4 ? anchor.x - width : anchor.x;
      top = anchor.y + height > window.innerHeight - 4 ? anchor.y - height : anchor.y;
    }
    left = Math.max(4, Math.min(left, window.innerWidth - width - 4));
    top = Math.max(4, top);
    setPosition({ left, top });
    element.focus();
  }, [anchor, align]);

  useLayoutEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (menu.current?.contains(event.target as Node)) return;
      if (anchor instanceof HTMLElement && anchor.contains(event.target as Node)) return;
      onClose("dismiss");
    };
    const blur = () => onClose("dismiss");
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", blur);
    return () => {
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", blur);
    };
  }, [anchor, onClose]);

  const select = (index: number) => {
    const item = actionable[index];
    if (!item || item.disabled) return;
    onClose("select");
    item.onSelect();
  };

  const move = (from: number, step: number) => {
    for (let i = 1; i <= actionable.length; i++) {
      const next = (from + step * i + actionable.length * 4) % actionable.length;
      if (!actionable[next]!.disabled) return next;
    }
    return from;
  };

  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation();
    switch (event.key) {
      case "ArrowDown":
        setActive((index) => move(index, 1));
        break;
      case "ArrowUp":
        setActive((index) => move(index < 0 ? 0 : index, -1));
        break;
      case "Home":
        setActive(move(-1, 1));
        break;
      case "End":
        setActive(move(actionable.length, -1));
        break;
      case "Enter":
      case " ":
        select(active);
        break;
      case "Escape":
        onClose("dismiss");
        break;
      case "Tab":
        onClose("dismiss");
        return;
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.altKey) {
          const letter = event.key.toLowerCase();
          const start = active + 1;
          for (let i = 0; i < actionable.length; i++) {
            const index = (start + i) % actionable.length;
            const item = actionable[index]!;
            if (!item.disabled && item.label.toLowerCase().startsWith(letter)) {
              setActive(index);
              break;
            }
          }
        }
        return;
    }
    event.preventDefault();
  };

  const hasIcons = actionable.some((item) => item.icon || item.swatch || item.checked !== undefined);
  let actionIndex = -1;

  return createPortal(
    <div
      ref={menu}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      className={styles.menu}
      // Opacity, not visibility: a visibility:hidden element cannot take focus.
      style={position ? { left: position.left, top: position.top } : { left: 0, top: 0, opacity: 0 }}
      onKeyDown={onKeyDown}
      aria-activedescendant={active >= 0 ? `menu-item-${active}` : undefined}
    >
      {items.map((item) => {
        if (item.type === "separator") return <div key={item.id} className={styles.separator} role="separator" />;
        if (item.type === "header") {
          return (
            <div key={item.id} className={styles.header} role="presentation">
              {item.label}
            </div>
          );
        }
        const index = ++actionIndex;
        const role = item.radio ? "menuitemradio" : item.checked !== undefined ? "menuitemcheckbox" : "menuitem";
        return (
          <div
            key={item.id}
            id={`menu-item-${index}`}
            role={role}
            aria-checked={item.checked !== undefined ? item.checked : undefined}
            aria-disabled={item.disabled || undefined}
            title={item.disabled ? item.title : undefined}
            className={cx(
              styles.item,
              index === active && styles.active,
              item.danger && styles.danger,
              item.image && styles.withImage,
            )}
            onPointerMove={() => !item.disabled && setActive(index)}
            onClick={() => select(index)}
          >
            {hasIcons && (
              <span className={styles.icon}>
                {item.swatch ? (
                  <span
                    className={cx(styles.swatch, item.checked && styles.swatchChecked)}
                    style={{ background: item.swatch }}
                  />
                ) : item.radio && item.checked ? (
                  <span className={styles.dot} />
                ) : item.checked ? (
                  <Icon icon={Check} />
                ) : item.icon ? (
                  <Icon icon={item.icon} />
                ) : null}
              </span>
            )}
            {item.image && <img className={styles.image} src={item.image} alt="" draggable={false} />}
            <span className={styles.label}>{item.label}</span>
            {item.shortcut && <span className={styles.shortcut}>{item.shortcut}</span>}
          </div>
        );
      })}
    </div>,
    document.body,
  );
}

/** A button that opens a menu below it. */
export function useMenu() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return {
    anchor,
    open: (element: HTMLElement) => setAnchor(element),
    toggle: (element: HTMLElement) => setAnchor((current) => (current ? null : element)),
    close: (reason: "select" | "dismiss") => {
      if (reason === "dismiss") anchor?.focus();
      setAnchor(null);
    },
  };
}
