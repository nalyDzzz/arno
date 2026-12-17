// SPDX-License-Identifier: GPL-3.0-or-later
// Why an Organize tool can't act on a document, in plain words for its
// tooltip (DESIGN.md 6: disabled controls explain why). The engine is the
// authority and refuses with `restricted`; these checks only keep the tools
// honest before anyone clicks. Pure, so it can be tested.
import type { DocumentInfo } from "../lib/api/types";

/**
 * - pages: rotate, delete, move, insert (PDF assembly permission)
 * - duplicate: also copies content (copy permission)
 * - stamps: changes page content (modify permission)
 * - output: extract, split, export (copy permission)
 */
export type OrganizeAction = "pages" | "duplicate" | "stamps" | "output";

type Doc = Pick<DocumentInfo, "needsRepair" | "permissions" | "isEncrypted" | "signed">;

/**
 * DocumentInfo has no separate "certified" flag: a signed document whose
 * permissions forbid assembly without encryption is certified (DocMDP).
 */
export function isCertified(doc: Doc) {
  return Boolean(doc.signed) && !doc.isEncrypted && (doc.permissions.assemble === false || !doc.permissions.modify);
}

export function organizeBlock(doc: Doc, action: OrganizeAction): string | null {
  if (doc.needsRepair) return "This file is damaged, so Recto opens it view-only.";
  const { assemble, copy, modify } = doc.permissions;
  const certified = isCertified(doc);
  if (action === "output") {
    return copy === false ? "The document's permissions don't allow copying its pages into another file." : null;
  }
  if (action === "stamps") {
    if (modify) return null;
    return certified
      ? "This document is certified: its signature doesn't allow changes to page content."
      : "The document's permissions don't allow changing page content.";
  }
  if (assemble === false) {
    if (certified) return "This document is certified: its signature doesn't allow adding, removing or moving pages.";
    if (doc.signed) return "The document's permissions or its certification don't allow changing pages.";
    return "The document's permissions don't allow changing pages.";
  }
  if (action === "duplicate" && copy === false) return "The document's permissions don't allow copying pages.";
  return null;
}

/** Tooltip text: the tool's own tip, or why it is disabled. */
export function toolTip(tip: string, blocked: string | null, empty?: string) {
  return blocked ?? empty ?? tip;
}
