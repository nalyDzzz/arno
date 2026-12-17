// SPDX-License-Identifier: GPL-3.0-or-later
import type { LucideIcon } from "lucide-react";
import {
  forwardRef,
  useRef,
  type ButtonHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import styles from "./controls.module.css";

export function cx(...names: (string | false | null | undefined)[]) {
  return names.filter(Boolean).join(" ");
}

/** Lucide icon at an absolute 1.5px stroke (DESIGN.md: icons). */
export function Icon({ icon: Glyph, size = 16 }: { icon: LucideIcon; size?: number }) {
  return <Glyph size={size} strokeWidth={1.5} absoluteStrokeWidth aria-hidden="true" />;
}

interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: LucideIcon;
  label: string;
  /** Tooltip text; defaults to the label. Add the shortcut after two spaces. */
  tip?: string | null;
  tipAlign?: "start" | "end";
  tipSide?: "top";
  small?: boolean;
  pressed?: boolean;
  /** Disabled but still focusable inside composite widgets. */
  inert?: boolean;
  iconSize?: number;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, tip, tipAlign, tipSide, small, pressed, inert, iconSize, className, onClick, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      className={cx(styles.iconButton, small && styles.small, className)}
      aria-label={label}
      aria-pressed={pressed}
      aria-disabled={inert || undefined}
      data-tip={tip === null ? undefined : (tip ?? label)}
      data-tip-align={tipAlign}
      data-tip-side={tipSide}
      onClick={inert ? undefined : onClick}
      {...rest}
    >
      <Icon icon={icon} size={iconSize ?? (small ? 16 : 18)} />
    </button>
  );
});

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "subtle";
  large?: boolean;
  icon?: LucideIcon;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", large, icon, className, children, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx(
        styles.button,
        variant === "primary" && styles.primary,
        variant === "subtle" && styles.subtle,
        large && styles.large,
        className,
      )}
      {...rest}
    >
      {icon && <Icon icon={icon} size={large ? 20 : 16} />}
      {children}
    </button>
  );
});

export function Divider() {
  return <span className={styles.divider} aria-hidden="true" />;
}

export function Spinner({ label }: { label?: string }) {
  return <span className={styles.spinner} role={label ? "status" : undefined} aria-label={label} />;
}

export interface SegmentItem<V extends string> {
  value: V;
  label: string;
  icon?: LucideIcon;
  tip?: string;
  disabled?: boolean;
}

/**
 * Windows 11 SelectorBar: a radiogroup with arrow-key navigation and a
 * roving tab stop. Text items reserve their semibold width.
 */
export function Segmented<V extends string>({
  label,
  items,
  value,
  onChange,
  variant = "text",
  className,
}: {
  label: string;
  items: SegmentItem<V>[];
  value: V;
  onChange: (value: V) => void;
  variant?: "text" | "icons";
  className?: string;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent) => {
    const keys: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
    const step = keys[event.key];
    // Alt+Left and friends are app shortcuts, not moves within the group.
    if (!step || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const index = items.findIndex((item) => item.value === value);
    for (let i = 1; i <= items.length; i++) {
      const next = (index + step * i + items.length) % items.length;
      if (!items[next]!.disabled) {
        refs.current[next]?.focus();
        onChange(items[next]!.value);
        return;
      }
    }
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cx(styles.segmented, variant === "icons" && styles.icons, className)}
      onKeyDown={onKeyDown}
    >
      {items.map((item, index) => {
        const checked = item.value === value;
        return (
          <button
            key={item.value}
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-disabled={item.disabled || undefined}
            aria-label={variant === "icons" ? item.label : undefined}
            tabIndex={checked ? 0 : -1}
            className={styles.segment}
            data-tip={item.tip ?? (variant === "icons" ? item.label : undefined)}
            onClick={() => !item.disabled && onChange(item.value)}
          >
            {variant === "icons" && item.icon ? (
              <Icon icon={item.icon} size={18} />
            ) : (
              <span className={styles.segmentLabel} data-text={item.label}>
                <span>{item.label}</span>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function Field({
  icon,
  invalid,
  className,
  children,
}: {
  icon?: LucideIcon;
  invalid?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <label className={cx(styles.field, className)} data-invalid={invalid || undefined}>
      {icon && <Icon icon={icon} size={16} />}
      {children}
    </label>
  );
}
