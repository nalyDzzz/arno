// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { pushToast, type Toast } from "./toasts";

const toast = (id: number, kind: Toast["kind"] = "info", key?: string): Toast => ({
  id,
  kind,
  text: `t${id}`,
  key,
});

describe("toasts", () => {
  test("keeps the newest three, newest last", () => {
    let list: Toast[] = [];
    for (let id = 1; id <= 5; id++) list = pushToast(list, toast(id));
    expect(list.map((item) => item.id)).toEqual([3, 4, 5]);
  });

  test("drops the oldest non-error toast before an error", () => {
    let list = [toast(1, "error"), toast(2), toast(3)];
    list = pushToast(list, toast(4));
    expect(list.map((item) => item.id)).toEqual([1, 3, 4]);
  });

  test("errors give way to newer errors when nothing else is left", () => {
    let list = [toast(1, "error"), toast(2, "error"), toast(3, "error")];
    list = pushToast(list, toast(4, "error"));
    expect(list.map((item) => item.id)).toEqual([2, 3, 4]);
  });

  test("a toast with the same key replaces the earlier one", () => {
    let list = [toast(1, "info", "copy"), toast(2)];
    list = pushToast(list, toast(3, "info", "copy"));
    expect(list.map((item) => item.id)).toEqual([2, 3]);
  });
});
