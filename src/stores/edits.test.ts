// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, test } from "vitest";
import type { EditResult } from "../lib/api/types";
import {
  friendlyLabel,
  applyEditResult,
  changedPages,
  initialEditState,
  onPagesChanged,
  pageRevision,
  undoText,
  useEdits,
} from "./edits";

function result(patch: Partial<EditResult> = {}): EditResult {
  return {
    changedPages: [],
    dirty: true,
    canUndo: true,
    canRedo: false,
    removedDestinations: 0,
    strippedJavaScript: 0,
    removedContentRecoverable: false,
    ...patch,
  };
}

describe("applying edit results", () => {
  test("records page revisions and the undo state", () => {
    const state = applyEditResult(
      initialEditState(),
      result({ changedPages: [{ pageIndex: 2, revision: 1 }], undoLabel: "Add highlight" }),
    );
    expect(state.revisions).toEqual({ 2: 1 });
    expect(state).toMatchObject({ dirty: true, canUndo: true, canRedo: false, undoLabel: "Add highlight" });
    expect(state.version).toBe(1);
  });

  test("keeps unchanged pages and never moves a revision back", () => {
    let state = applyEditResult(undefined, result({ changedPages: [{ pageIndex: 0, revision: 3 }] }));
    state = applyEditResult(
      state,
      result({
        changedPages: [
          { pageIndex: 0, revision: 2 },
          { pageIndex: 5, revision: 1 },
        ],
      }),
    );
    expect(state.revisions).toEqual({ 0: 3, 5: 1 });
  });

  test("undo advances revisions too, and the labels follow availability", () => {
    let state = applyEditResult(
      undefined,
      result({ changedPages: [{ pageIndex: 1, revision: 1 }], undoLabel: "Add note" }),
    );
    state = applyEditResult(
      state,
      result({
        changedPages: [{ pageIndex: 1, revision: 2 }],
        dirty: false,
        canUndo: false,
        canRedo: true,
        undoLabel: "stale",
        redoLabel: "Add note",
      }),
    );
    expect(state.revisions[1]).toBe(2);
    expect(state.dirty).toBe(false);
    expect(state.undoLabel).toBeUndefined();
    expect(state.redoLabel).toBe("Add note");
  });

  test("an unchanged result keeps the same revisions object", () => {
    const first = applyEditResult(undefined, result({ changedPages: [{ pageIndex: 0, revision: 1 }] }));
    const second = applyEditResult(first, result({ changedPages: [{ pageIndex: 0, revision: 1 }] }));
    expect(second.revisions).toBe(first.revisions);
    expect(changedPages(first, second)).toEqual([]);
  });

  test("lists pages whose revision changed", () => {
    const before = applyEditResult(undefined, result({ changedPages: [{ pageIndex: 0, revision: 1 }] }));
    const after = applyEditResult(
      before,
      result({
        changedPages: [
          { pageIndex: 0, revision: 1 },
          { pageIndex: 4, revision: 2 },
        ],
      }),
    );
    expect(changedPages(before, after)).toEqual([4]);
  });

  test("names undo and redo after the engine's labels", () => {
    const state = applyEditResult(undefined, result({ undoLabel: "Add highlight", canRedo: true, redoLabel: "Delete note" }));
    expect(undoText(state, "undo")).toBe("Undo add highlight");
    expect(undoText(state, "redo")).toBe("Redo delete note");
    expect(undoText(undefined, "undo")).toBe("Undo");
  });
});

describe("edits store", () => {
  beforeEach(() => useEdits.setState({ docs: {} }));

  test("applies results per document and tells listeners which pages changed", () => {
    const seen: [string, number[]][] = [];
    const stop = onPagesChanged((docId, pages) => seen.push([docId, pages]));
    useEdits.getState().open("a", false);
    useEdits.getState().open("b", false);
    useEdits.getState().apply("a", result({ changedPages: [{ pageIndex: 3, revision: 1 }] }));
    stop();
    expect(pageRevision("a", 3)).toBe(1);
    expect(pageRevision("b", 3)).toBe(0);
    expect(seen).toEqual([["a", [3]]]);
    expect(useEdits.getState().docs.a!.dirty).toBe(true);
  });

  test("forgets a closed document", () => {
    useEdits.getState().open("a", true);
    useEdits.getState().forget("a");
    expect(useEdits.getState().docs.a).toBeUndefined();
    expect(pageRevision("a", 0)).toBe(0);
  });
});

test("undo labels use the tools' names for annotation kinds", () => {
  expect(friendlyLabel("Edit circle")).toBe("Edit ellipse");
  expect(friendlyLabel("Add square")).toBe("Add rectangle");
  expect(friendlyLabel("Delete ink")).toBe("Delete drawing");
  expect(friendlyLabel("Add highlight")).toBe("Add highlight");
});
