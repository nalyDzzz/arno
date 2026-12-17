// SPDX-License-Identifier: GPL-3.0-or-later
// The comments panel's model: every annotation grouped by page in reading
// order, a type filter, and what each entry says about itself.
import type { Annotation, PageInfo } from "../lib/api/types";
import { annotationKind } from "../annotate/tools";

export type CommentCategory = "notes" | "markup" | "drawings" | "text" | "stamps" | "other";

export const CATEGORIES: readonly { id: CommentCategory; label: string }[] = [
  { id: "notes", label: "Notes" },
  { id: "markup", label: "Highlights and text markup" },
  { id: "drawings", label: "Drawings and shapes" },
  { id: "text", label: "Text boxes" },
  { id: "stamps", label: "Signatures and stamps" },
  { id: "other", label: "Other" },
];

const BY_SUBTYPE: Record<string, CommentCategory> = {
  Text: "notes",
  Highlight: "markup",
  Underline: "markup",
  StrikeOut: "markup",
  Squiggly: "markup",
  Ink: "drawings",
  Square: "drawings",
  Circle: "drawings",
  Line: "drawings",
  Polygon: "drawings",
  PolyLine: "drawings",
  FreeText: "text",
  Stamp: "stamps",
};

export function commentCategory(annotation: Pick<Annotation, "subtype">): CommentCategory {
  return BY_SUBTYPE[annotation.subtype] ?? "other";
}

export interface CommentGroup {
  page: number;
  /** "Page 3", or "Page iii" when the document labels its pages. */
  label: string;
  items: Annotation[];
}

/** Top to bottom, then left to right, as the page reads. */
function readingOrder(a: Annotation, b: Annotation) {
  const dy = a.rect.y - b.rect.y;
  if (Math.abs(dy) > 2) return dy;
  return a.rect.x - b.rect.x;
}

export function pageHeading(pages: readonly Pick<PageInfo, "label">[], page: number) {
  return `Page ${pages[page]?.label || page + 1}`;
}

/** Pages with comments, in page order, keeping only the shown categories. */
export function groupComments(
  byPage: ReadonlyMap<number, readonly Annotation[]>,
  hidden: ReadonlySet<CommentCategory>,
  pages: readonly Pick<PageInfo, "label">[],
): CommentGroup[] {
  const groups: CommentGroup[] = [];
  for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
    const items = byPage
      .get(page)!
      .filter((annotation) => !hidden.has(commentCategory(annotation)))
      .sort(readingOrder);
    if (items.length > 0) groups.push({ page, label: pageHeading(pages, page), items });
  }
  return groups;
}

/** How many comments of each category the document has (for the filter). */
export function countCategories(byPage: ReadonlyMap<number, readonly Annotation[]>) {
  const counts = new Map<CommentCategory, number>();
  for (const list of byPage.values()) {
    for (const annotation of list) {
      const category = commentCategory(annotation);
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
  }
  return counts;
}

/** The entry's title: its kind, with Recto's signatures named as such. */
export function commentTitle(annotation: Pick<Annotation, "subtype" | "contents" | "lineEndings">) {
  if (annotation.subtype === "Stamp" && (annotation.contents === "Signature" || annotation.contents === "Initials")) {
    return annotation.contents;
  }
  if (annotation.subtype === "Text") return "Note";
  if (annotation.subtype === "Ink") return "Drawing";
  return annotationKind(annotation);
}

/** The text to show under the title (a signature's "Signature" is its title). */
export function commentText(annotation: Pick<Annotation, "subtype" | "contents">) {
  if (annotation.subtype === "Stamp" && (annotation.contents === "Signature" || annotation.contents === "Initials")) {
    return "";
  }
  return annotation.contents.trim();
}

/** The next entry for arrow keys in a flat list of ids. */
export function stepEntry(ids: readonly string[], current: string | null, key: string): string | null {
  if (ids.length === 0) return null;
  const index = current === null ? -1 : ids.indexOf(current);
  switch (key) {
    case "ArrowDown":
      return ids[Math.min(index + 1, ids.length - 1)]!;
    case "ArrowUp":
      return ids[Math.max(index - 1, 0)]!;
    case "Home":
      return ids[0]!;
    case "End":
      return ids[ids.length - 1]!;
    default:
      return current;
  }
}
