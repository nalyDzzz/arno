// SPDX-License-Identifier: GPL-3.0-or-later
// Form filling without React: which fields take part, the order Tab visits
// them in across pages, the value a click on a box commits, and how big the
// text in a field is drawn.
import type { FormField } from "../lib/api/types";

/** A field on a page: what Tab moves between. */
export interface FieldRef {
  page: number;
  id: string;
}

/** Fields the user fills in Recto (buttons and certificate fields are the engine's read-only kinds). */
export function isFillable(field: Pick<FormField, "kind" | "readOnly">) {
  if (field.readOnly) return false;
  return (
    field.kind === "text" ||
    field.kind === "checkbox" ||
    field.kind === "radio" ||
    field.kind === "combo" ||
    field.kind === "list"
  );
}

/**
 * Reading order on a page: rows top to bottom (fields whose vertical
 * centers are within half the shorter height share a row), then left to
 * right. Coordinates are page points with a top-left origin.
 */
export function readingOrder(a: Pick<FormField, "rect">, b: Pick<FormField, "rect">) {
  const ca = a.rect.y + a.rect.height / 2;
  const cb = b.rect.y + b.rect.height / 2;
  const tolerance = Math.min(a.rect.height, b.rect.height) / 2;
  if (Math.abs(ca - cb) > tolerance) return ca - cb;
  return a.rect.x - b.rect.x;
}

/**
 * The tab stops on one page, in order. A radio group is one stop: its
 * checked button, or its first when none is checked (as browsers do).
 */
export function pageTabStops(fields: readonly FormField[]): FormField[] {
  const ordered = fields.filter(isFillable).sort(readingOrder);
  const stops: FormField[] = [];
  const groups = new Set<string>();
  for (const field of ordered) {
    if (field.kind === "radio" && field.groupId) {
      if (groups.has(field.groupId)) continue;
      groups.add(field.groupId);
      const members = ordered.filter((other) => other.kind === "radio" && other.groupId === field.groupId);
      stops.push(members.find((member) => member.checked) ?? field);
      continue;
    }
    stops.push(field);
  }
  return stops;
}

/**
 * The next tab stop after `current` (or before it, with Shift), looking
 * through pages in order and wrapping around the document. `fieldsOn`
 * returns a page's fields, loading them if needed; null when unavailable.
 * A radio button stands for its group's stop.
 */
export async function nextTabStop(
  pageCount: number,
  current: FieldRef & { groupId?: string },
  backwards: boolean,
  fieldsOn: (page: number) => Promise<readonly FormField[] | null>,
): Promise<FieldRef | null> {
  const here = pageTabStops((await fieldsOn(current.page)) ?? []);
  const index = here.findIndex(
    (field) =>
      field.id === current.id ||
      (current.groupId !== undefined && field.kind === "radio" && field.groupId === current.groupId),
  );
  const step = backwards ? -1 : 1;
  const nextHere = index >= 0 ? here[index + step] : undefined;
  if (nextHere) return { page: current.page, id: nextHere.id };
  for (let offset = 1; offset <= pageCount; offset++) {
    const page = (((current.page + step * offset) % pageCount) + pageCount) % pageCount;
    const stops = pageTabStops((await fieldsOn(page)) ?? []);
    if (stops.length === 0) continue;
    const field = backwards ? stops[stops.length - 1]! : stops[0]!;
    return { page, id: field.id };
  }
  return null;
}

/** The radio buttons of a group on a page, in reading order (arrow keys move through them). */
export function radioGroup(fields: readonly FormField[], groupId: string): FormField[] {
  return fields.filter((field) => field.kind === "radio" && field.groupId === groupId).sort(readingOrder);
}

/**
 * A screen reader's name for a box. A radio button says which choice it is:
 * its export value, or its place in the group when PDFium didn't report one
 * (unchecked buttons often come back as "On").
 */
export function boxLabel(field: FormField, fields: readonly FormField[]): string {
  if (field.kind !== "radio" || !field.groupId) return field.name;
  if (field.exportValue && field.exportValue !== "On") return `${field.name}: ${field.exportValue}`;
  const group = radioGroup(fields, field.groupId);
  return `${field.name}: option ${group.findIndex((member) => member.id === field.id) + 1} of ${group.length}`;
}

/**
 * What a click on a box commits: a checkbox toggles between its export
 * value and "Off"; a radio button selects its own export value. PDFium may
 * omit an unchecked export state; the engine resolves "On" to the stored one.
 */
export function toggledValue(field: Pick<FormField, "kind" | "checked" | "exportValue">): string {
  const on = field.exportValue || "On";
  if (field.kind === "radio") return on;
  return field.checked ? "Off" : on;
}

/** Text a field accepts: cut to its maximum length. */
export function fitText(value: string, maxLength?: number) {
  if (!maxLength || maxLength <= 0) return value;
  return [...value].slice(0, maxLength).join("");
}

/**
 * Font size in points for editing text in a field: what fits a single line
 * (as auto-size does), capped at 12; multiline fields use a reading size.
 */
export function editFontSize(field: Pick<FormField, "rect" | "multiline">) {
  if (field.multiline) return Math.max(6, Math.min(12, field.rect.height / 3));
  return Math.max(6, Math.min(12, field.rect.height * 0.7));
}

/** The value as the field shows it: a choice's label, not its stored value. */
export function displayValue(field: Pick<FormField, "value" | "options">) {
  return field.options.find((option) => option.value === field.value)?.label ?? field.value;
}
