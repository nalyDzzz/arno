// SPDX-License-Identifier: GPL-3.0-or-later
// Color swatches (DESIGN.md 6): 20px circles in 32px targets, a radiogroup
// with arrow keys and a roving tab stop.
import { useRef, type KeyboardEvent } from "react";
import type { Color } from "../lib/api/types";
import { cx } from "../components/controls";
import { hexToColor, sameColor, type Swatch } from "./tools";
import styles from "./Annotate.module.css";

export function Swatches({
  label,
  palette,
  value,
  onChange,
  disabled,
  disabledReason,
  small,
}: {
  label: string;
  palette: readonly Swatch[];
  value: Color | undefined;
  onChange: (color: Color) => void;
  disabled?: boolean;
  disabledReason?: string;
  small?: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const checkedIndex = palette.findIndex((swatch) => value && sameColor(hexToColor(swatch.hex), value));
  const focusIndex = checkedIndex >= 0 ? checkedIndex : 0;
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step || event.altKey || event.ctrlKey) return;
    event.preventDefault();
    event.stopPropagation();
    const next = (focusIndex + step + palette.length) % palette.length;
    refs.current[next]?.focus();
    if (!disabled) onChange(hexToColor(palette[next]!.hex));
  };
  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={cx(styles.swatches, small && styles.smallSwatches)}
      onKeyDown={onKeyDown}
    >
      {palette.map((swatch, index) => (
        <button
          key={swatch.hex}
          ref={(element) => {
            refs.current[index] = element;
          }}
          type="button"
          role="radio"
          aria-checked={index === checkedIndex}
          aria-label={swatch.name}
          aria-disabled={disabled || undefined}
          tabIndex={index === focusIndex ? 0 : -1}
          className={styles.swatch}
          data-tip={disabled && disabledReason ? disabledReason : swatch.name}
          onClick={() => !disabled && onChange(hexToColor(swatch.hex))}
        >
          <i style={{ background: swatch.hex }} />
        </button>
      ))}
    </div>
  );
}
