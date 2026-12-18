// SPDX-License-Identifier: GPL-3.0-or-later
// The words for a tool's current style, for the style button's accessible
// name ("Yellow, 50% opacity").
import type { Color } from "../lib/api/types";
import type { StyleOption } from "./tools";

export interface StyleValues {
  color?: Color;
  opacity?: number;
  strokeWidth?: number;
  fontSize?: number;
}

function points(value: number) {
  return `${Number.isInteger(value) ? value : value.toFixed(1)} pt`;
}

/** Names the options a tool has; full opacity goes unsaid. */
export function styleSummary(
  options: readonly StyleOption[],
  style: StyleValues,
  nameColor: (color: Color) => string,
): string {
  const parts: string[] = [];
  if (options.includes("color") && style.color) parts.push(nameColor(style.color));
  const opacity = style.opacity ?? 1;
  if (options.includes("opacity") && opacity < 1) parts.push(`${Math.round(opacity * 100)}% opacity`);
  if (options.includes("strokeWidth")) parts.push(`${points(style.strokeWidth ?? 1)} line`);
  if (options.includes("fontSize")) parts.push(`${points(style.fontSize ?? 12)} text`);
  return parts.join(", ");
}

/** The listed value closest to `value`, so a 0.6 opacity still checks a choice. */
export function nearestChoice(choices: readonly number[], value: number): number {
  return choices.reduce((best, choice) => (Math.abs(choice - value) < Math.abs(best - value) ? choice : best));
}
