// SPDX-License-Identifier: GPL-3.0-or-later
// Flyouts anchored to something on the page or in the chrome (DESIGN.md 6:
// --color-overlay, --radius-md, --shadow-flyout): note editor, annotation
// properties, the quick-annotate bar. They follow their anchor while the
// canvas scrolls, close on Esc or a press outside, and return focus.
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cx } from "./controls";
import styles from "./Popover.module.css";

export interface PopoverProps {
  /** The anchor's box in client coordinates, or null when it is gone. */
  anchor: () => DOMRect | null;
  label: string;
  children: ReactNode;
  onClose: (reason: "escape" | "outside") => void;
  /** Below the anchor by default; above for the quick-annotate bar. */
  side?: "below" | "above";
  /** Take focus on open (dialog-like) or leave it where it is (toolbars). */
  focus?: boolean;
  role?: "dialog" | "toolbar";
  className?: string;
  /** Presses inside these elements don't close it (the anchor, a menu). */
  keepOpenFor?: (target: Element) => boolean;
}

// Roving groups (swatches, segmented controls) mark all but their tab stop
// with tabindex -1; focus goes to the stop, the checked choice.
const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]), textarea, [tabindex]:not([tabindex="-1"])';
const GAP = 8;

export function Popover({
  anchor,
  label,
  children,
  onClose,
  side = "below",
  focus = true,
  role = "dialog",
  className,
  keepOpenFor,
}: PopoverProps) {
  const panel = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const latest = useRef({ anchor, onClose, keepOpenFor, side, place: () => {} });
  useLayoutEffect(() => {
    latest.current = { ...latest.current, anchor, onClose, keepOpenFor, side };
    // The anchor can move with the content (a list that loaded): follow it.
    latest.current.place();
  });

  useLayoutEffect(() => {
    let frame = 0;
    const place = () => {
      frame = 0;
      const element = panel.current;
      const box = latest.current.anchor();
      if (!element || !box) {
        setPosition(null);
        return;
      }
      const { width, height } = element.getBoundingClientRect();
      let top = latest.current.side === "above" ? box.top - height - GAP : box.bottom + GAP;
      if (top + height > window.innerHeight - 4) top = box.top - height - GAP;
      if (top < 4) top = Math.min(box.bottom + GAP, window.innerHeight - height - 4);
      const left = Math.max(4, Math.min(box.left + box.width / 2 - width / 2, window.innerWidth - width - 4));
      setPosition((current) =>
        current && Math.abs(current.left - left) < 0.5 && Math.abs(current.top - top) < 0.5 ? current : { left, top },
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    latest.current.place = schedule;
    place();
    const observer = new ResizeObserver(schedule);
    if (panel.current) observer.observe(panel.current);
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = panel.current;
    if (focus) element?.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (element?.contains(target)) return;
      if (target.closest?.("[role=menu]")) return;
      if (latest.current.keepOpenFor?.(target)) return;
      latest.current.onClose("outside");
    };
    window.addEventListener("pointerdown", outside, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      if (focus && element?.contains(document.activeElement) && previous && document.contains(previous)) {
        previous.focus({ preventScroll: true });
      }
    };
    // Once per open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      event.stopPropagation();
      onClose("escape");
    }
  };

  return createPortal(
    <div
      ref={panel}
      role={role}
      aria-label={label}
      className={cx(styles.popover, className)}
      style={position ? { left: position.left, top: position.top } : { left: -9999, top: 0, opacity: 0 }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
}
