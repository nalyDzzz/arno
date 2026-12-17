// SPDX-License-Identifier: GPL-3.0-or-later
// What editing and saving errors mean to the reader (DESIGN.md 7: say what
// happened and what to do next, no apologies). Messages from the engine are
// written for developers; the codes are stable, so the copy keys off them.
import type { AppError } from "../lib/api/types";

/** Characters named in an unsupportedCharacters message, as "中 (U+4E2D)". */
export function unsupportedCharacters(message: string): string[] {
  const found: string[] = [];
  const seen = new Set<number>();
  for (const match of message.matchAll(/U\+([0-9A-Fa-f]{4,6})/g)) {
    const code = Number.parseInt(match[1]!, 16);
    if (seen.has(code)) continue;
    seen.add(code);
    const char = String.fromCodePoint(code);
    // Invisible and control characters are shown by their code only.
    const visible = /[\p{L}\p{N}\p{P}\p{S}]/u.test(char);
    found.push(visible ? `${char} (U+${match[1]!.toUpperCase()})` : `U+${match[1]!.toUpperCase()}`);
  }
  return found;
}

function list(items: string[]) {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

export type EditAction =
  | "edit"
  | "annotate"
  | "fill"
  | "save"
  | "flatten"
  | "undo"
  | "print"
  /** Page changes in Organize. */
  | "organize"
  /** New files made from pages or images (extract, split, merge, export). */
  | "output"
  /** Pages or images added from other files. */
  | "import";

/** One or two sentences for a toast or a dialog. */
export function editErrorText(error: AppError, action: EditAction = "edit"): string {
  switch (error.code) {
    case "readOnlyFile":
      return "This file is read-only, so Recto can't save over it. Use Save as to save a copy somewhere else.";
    case "saveFailed":
      return "Recto couldn't save the file. Your changes are still open here: try again, or use Save as to save a copy.";
    case "restricted":
      if (action === "print") return "The document's permissions don't allow printing.";
      if (action === "fill") return "The document's permissions don't allow filling in its form.";
      if (action === "flatten")
        return "The document's permissions don't allow changing its pages, which flattening needs.";
      if (action === "organize") return "The document's permissions don't allow changing its pages.";
      if (action === "output") return "The document's permissions don't allow copying its pages into another file.";
      if (action === "import") return "That file's permissions don't allow copying its pages.";
      return "The document's permissions don't allow this change.";
    case "needsRepair":
      return "This file is damaged, so Recto opens it view-only. Repairing files comes in a later version.";
    case "unsupportedCharacters": {
      const chars = unsupportedCharacters(error.message);
      const what = chars.length ? list(chars) : "some of these characters";
      return `Recto can't write ${what} into the page yet: the built-in font covers Western European letters only. Remove ${chars.length === 1 ? "it" : "them"} and try again.`;
    }
    case "unsupportedAnnotation":
      return "This annotation comes from another app and its style is locked. Recto can move or delete it, but not restyle it.";
    case "unsupportedXfa":
      return "This form is built with XFA, which Recto can't fill. Use an app that supports XFA forms.";
    case "unsavedChanges":
      return "The document changed before it closed. Close again to review the unsaved changes.";
    case "invalidEdit":
      return "Recto couldn't make that change because the document changed. Try again.";
    case "unsupported":
      if (action === "save")
        return "Recto saves changes as an update added to the end of the file. Rewriting the whole file comes in a later version.";
      return "Recto can't make this change to this file yet.";
    case "io":
      return "Recto couldn't read or write the file. Check that it is still there and try again.";
    case "fileNotFound":
      return "The file is no longer where Recto opened it from.";
    case "pageOutOfRange":
    case "brokenPage":
      return "That page can't be changed because Recto can't load it.";
    case "signedDocument":
      return "This document is digitally signed. Changing its pages makes the signature report that the document was modified after signing.";
    case "documentChanged":
      return "The document changed while Recto was working on it. Try again.";
    case "sourceInvalid":
      return "Recto couldn't read the other file: it is damaged or isn't a PDF.";
    case "pathExists":
      return "A file with that name already exists. Recto never replaces files here: choose another name or folder.";
    case "tooLarge":
      return "That is more than Recto can organize at once: up to 384 MB of PDF, or 128 MB per image. Try smaller files or fewer at a time.";
    case "passwordRequired":
    case "invalidPassword":
      return "That file is protected with a password.";
    case "invalidPdf":
      return "That file is damaged or isn't a PDF.";
    default:
      return "Recto couldn't make that change.";
  }
}
