// SPDX-License-Identifier: GPL-3.0-or-later
// Windows-style path helpers for display. The UI never touches the file
// system; these only split strings.

export function fileName(path: string) {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function folderOf(path: string) {
  const index = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return index > 0 ? path.slice(0, index) : "";
}

/** File name without a trailing .pdf, as tabs and the start screen show it. */
export function documentTitle(path: string) {
  return fileName(path).replace(/\.pdf$/i, "");
}

/** Comparison key: Windows paths are case-insensitive and accept either slash. */
export function pathKey(path: string) {
  return path.replace(/\//g, "\\").toLowerCase();
}

export function isPdfPath(path: string) {
  return /\.pdf$/i.test(path);
}

/**
 * Splits a label for middle ellipsis: the head shrinks with an ellipsis and
 * the tail (the distinguishing end of a file name) always stays visible.
 */
export function splitForMiddleEllipsis(text: string, tail = 8): [string, string] {
  if (text.length <= tail * 2) return [text, ""];
  return [text.slice(0, text.length - tail), text.slice(text.length - tail)];
}
