// SPDX-License-Identifier: GPL-3.0-or-later
export type CitationSegment =
  | { kind: "text"; text: string }
  | { kind: "citation"; text: string; from: number; to: number };

/** Inclusive, one-based physical pages. Preserve the original text even on malformed input. */
export function parseCitations(text: string): CitationSegment[] {
  const parts: CitationSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(
    /(?<!\[)\[(?:p\.\s*([1-9]\d*)|pp\.\s*([1-9]\d*)\s*[-–]\s*([1-9]\d*))\](?!\])/g,
  )) {
    const from = Number(match[1] ?? match[2]);
    const to = Number(match[3] ?? match[1]);
    if (!Number.isSafeInteger(to) || from > to) continue;
    if (cursor < match.index)
      parts.push({ kind: "text", text: text.slice(cursor, match.index) });
    parts.push({ kind: "citation", text: match[0], from, to });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length)
    parts.push({ kind: "text", text: text.slice(cursor) });
  return parts;
}
