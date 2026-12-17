// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from "vitest";
import { documentNotices } from "./notices";

const open = { annotate: true, fillForms: true, modify: true };
const doc = (patch: Partial<{ needsRepair: boolean; permissions: typeof open }> = {}) => ({
  needsRepair: false,
  permissions: open,
  ...patch,
});

test("an ordinary document gets no notice", () => {
  expect(documentNotices({ doc: doc(), recovered: false, signatureFields: 0 })).toEqual([]);
});

test("a damaged file is view-only, and that replaces the permissions notice", () => {
  const notices = documentNotices({
    doc: doc({ needsRepair: true, permissions: { annotate: false, fillForms: false, modify: false } }),
    recovered: false,
    signatureFields: 0,
  });
  expect(notices.map((notice) => notice.id)).toEqual(["repair"]);
});

test("restrictions name what is not allowed", () => {
  const [notice] = documentNotices({
    doc: doc({ permissions: { annotate: false, fillForms: false, modify: true } }),
    recovered: false,
    signatureFields: 0,
  });
  expect(notice!.text).toBe("The document's permissions don't allow you to add comments or fill in the form.");
  const [none] = documentNotices({
    doc: doc({ permissions: { annotate: false, fillForms: false, modify: false } }),
    recovered: false,
    signatureFields: 0,
  });
  expect(none!.text).toContain("You can read and print it");
});

test("page changes forbidden by permissions are named", () => {
  const [notice] = documentNotices({
    doc: { needsRepair: false, permissions: { ...open, assemble: false } },
    recovered: false,
    signatureFields: 0,
  });
  expect(notice!.text).toBe("The document's permissions don't allow you to add, remove or move pages.");
});

test("removed content that the file still holds gets a warning that stays", () => {
  const notices = documentNotices({ doc: doc(), recovered: false, signatureFields: 0, removedContentRecoverable: true });
  expect(notices.map((notice) => [notice.id, notice.tone])).toEqual([["removedContent", "warning"]]);
});

test("signatures and recovered copies say so", () => {
  const notices = documentNotices({ doc: doc(), recovered: true, signatureFields: 1 });
  expect(notices.map((notice) => notice.id)).toEqual(["recovered", "signed"]);
  expect(notices[1]!.text).toContain("new revision");
  const certified = documentNotices({
    doc: doc({ permissions: { annotate: true, fillForms: true, modify: false } }),
    recovered: false,
    signatureFields: 2,
  });
  expect(certified[0]!.text).toContain("certified");
});
