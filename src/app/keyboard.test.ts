// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import { dispatchKey, type FocusInfo, type KeyEventLike } from "./keyboard";

function key(
  keyName: string,
  code: string,
  mods: Partial<Pick<KeyEventLike, "ctrlKey" | "shiftKey" | "altKey" | "repeat">> = {},
) {
  const event = {
    key: keyName,
    code,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    defaultPrevented: false,
    ...mods,
    preventDefault: vi.fn(() => {
      event.defaultPrevented = true;
    }),
  };
  return event;
}

const canvas: FocusInfo = { inTextField: false, inWidget: false, dialog: "none" };
const button: FocusInfo = { inTextField: false, inWidget: true, dialog: "none" };
const field: FocusInfo = { inTextField: true, inWidget: true, dialog: "none" };
const passwordDialog: FocusInfo = { inTextField: true, inWidget: true, dialog: "tab" };
const settingsDialog: FocusInfo = { inTextField: false, inWidget: true, dialog: "window" };

describe("dispatchKey", () => {
  it("runs a command and prevents the default action", () => {
    const run = vi.fn(() => true);
    const event = key("o", "KeyO", { ctrlKey: true });
    expect(dispatchKey(event, canvas, run)).toBe("openFile");
    expect(run).toHaveBeenCalledWith("openFile", { repeat: false });
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("leaves the key alone when the command does not apply", () => {
    const run = vi.fn(() => false);
    const event = key("PageDown", "PageDown");
    expect(dispatchKey(event, canvas, run)).toBeNull();
    expect(run).toHaveBeenCalledWith("nextPage", { repeat: false });
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("always swallows Ctrl chords so WebView2 does not zoom or print", () => {
    const run = vi.fn(() => false);
    const zoom = key("=", "Equal", { ctrlKey: true });
    dispatchKey(zoom, canvas, run);
    expect(run).toHaveBeenCalledWith("zoomIn", { repeat: false });
    expect(zoom.preventDefault).toHaveBeenCalled();
  });

  it("keeps view keys out of text fields but lets Ctrl shortcuts through", () => {
    const run = vi.fn(() => true);
    expect(dispatchKey(key("Home", "Home"), field, run)).toBeNull();
    expect(dispatchKey(key("w", "KeyW", { ctrlKey: true }), field, run)).toBe("closeTab");
  });

  it("keeps canvas keys away from buttons, lists and tabs", () => {
    const run = vi.fn(() => true);
    expect(dispatchKey(key(" ", "Space"), button, run)).toBeNull();
    expect(dispatchKey(key("ArrowDown", "ArrowDown"), button, run)).toBeNull();
    expect(dispatchKey(key("PageDown", "PageDown"), button, run)).toBe("nextPage");
    expect(dispatchKey(key(" ", "Space"), canvas, run)).toBe("screenDown");
  });

  it("passes key repeat through", () => {
    const run = vi.fn(() => true);
    dispatchKey(key(" ", "Space", { repeat: true }), canvas, run);
    expect(run).toHaveBeenCalledWith("screenDown", { repeat: true });
  });

  it("allows only tab-level commands inside a tab-modal dialog", () => {
    const run = vi.fn(() => true);
    expect(dispatchKey(key("Tab", "Tab", { ctrlKey: true }), passwordDialog, run)).toBe("nextTab");
    expect(dispatchKey(key("2", "Digit2", { ctrlKey: true }), passwordDialog, run)).toBe("tab2");
    expect(dispatchKey(key("=", "Equal", { ctrlKey: true }), passwordDialog, run)).toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs nothing behind a window-modal dialog but still blocks reserved keys", () => {
    const run = vi.fn(() => true);
    const print = key("p", "KeyP", { ctrlKey: true });
    expect(dispatchKey(print, settingsDialog, run)).toBeNull();
    expect(print.preventDefault).toHaveBeenCalled();
    expect(dispatchKey(key("w", "KeyW", { ctrlKey: true }), settingsDialog, run)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("ignores events another handler already took and IME composition", () => {
    const run = vi.fn(() => true);
    const taken = key("o", "KeyO", { ctrlKey: true });
    taken.defaultPrevented = true;
    expect(dispatchKey(taken, canvas, run)).toBeNull();
    expect(dispatchKey({ ...key("o", "KeyO", { ctrlKey: true }), isComposing: true }, canvas, run)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
});
