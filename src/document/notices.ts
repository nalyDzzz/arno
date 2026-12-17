// SPDX-License-Identifier: GPL-3.0-or-later
// Which quiet notices a document gets under the toolbar (DESIGN.md 1.7,
// honest states): view-only because it needs repair, restricted editing,
// digital signatures, and recovered copies. Pure, so it can be tested.
import type { DocumentInfo } from "../lib/api/types";

export type NoticeId = "repair" | "restricted" | "signed" | "recovered";

export interface Notice {
  id: NoticeId;
  tone: "info" | "warning";
  text: string;
}

export interface NoticeInput {
  doc: Pick<DocumentInfo, "needsRepair" | "permissions">;
  recovered: boolean;
  /** Signature fields found so far (signed or empty). */
  signatureFields: number;
}

function joinActions(items: string[]) {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

export function documentNotices({ doc, recovered, signatureFields }: NoticeInput): Notice[] {
  const notices: Notice[] = [];
  if (recovered) {
    notices.push({
      id: "recovered",
      tone: "warning",
      text: "Recovered copy of unsaved changes. Save it to keep it.",
    });
  }
  if (doc.needsRepair) {
    notices.push({
      id: "repair",
      tone: "warning",
      text: "This file is damaged, so Recto opens it view-only. Repairing files comes in a later version.",
    });
  } else {
    const { annotate, fillForms, modify } = doc.permissions;
    if (!annotate && !fillForms && !modify) {
      notices.push({
        id: "restricted",
        tone: "info",
        text: "The document's permissions don't allow changes. You can read and print it.",
      });
    } else if (!annotate || !fillForms) {
      const blocked = [!annotate && "add comments", !fillForms && "fill in the form"].filter(Boolean) as string[];
      notices.push({
        id: "restricted",
        tone: "info",
        text: `The document's permissions don't allow you to ${joinActions(blocked)}.`,
      });
    }
  }
  if (signatureFields > 0) {
    notices.push({
      id: "signed",
      tone: "info",
      text: doc.permissions.modify
        ? "This document has signature fields. Recto saves changes as a new revision after any signature, and never flattens signature fields; some changes can still make a signature report that the document was modified."
        : "This document is certified with a signature that limits changes. Recto saves allowed changes as a new revision and never flattens signature fields.",
    });
  }
  return notices;
}
