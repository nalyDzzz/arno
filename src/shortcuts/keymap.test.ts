// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { keymap } from "./bindings";
import { createKeymap, eventKey, formatKeys, parseChord, type KeyLike } from "./keymap";

function key(key: string, code: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { key, code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

const idle = { inTextField: false, inWidget: false };
const typing = { inTextField: true, inWidget: false };
const inList = { inTextField: false, inWidget: true };

describe("normalizing keys", () => {
  test("plus and minus come from the physical key, with or without shift", () => {
    expect(eventKey({ key: "=", code: "Equal" })).toBe("plus");
    expect(eventKey({ key: "+", code: "Equal" })).toBe("plus");
    expect(eventKey({ key: "+", code: "NumpadAdd" })).toBe("plus");
    expect(eventKey({ key: "_", code: "Minus" })).toBe("minus");
  });

  test("digits ignore shift and letters follow the layout", () => {
    expect(eventKey({ key: "!", code: "Digit1" })).toBe("1");
    expect(eventKey({ key: "W", code: "KeyW" })).toBe("w");
    expect(eventKey({ key: "z", code: "KeyY" })).toBe("z");
    expect(eventKey({ key: "ц", code: "KeyW" })).toBe("w");
    expect(eventKey({ key: " ", code: "Space" })).toBe("space");
  });

  test("chords parse, and typos fail loudly", () => {
    expect(parseChord("Ctrl+Shift+Tab")).toBe("cs:tab");
    expect(parseChord("Ctrl+PgDn")).toBe("c:pagedown");
    expect(() => parseChord("Cmd+K")).toThrow();
    expect(() => parseChord("Ctrl+Bogus")).toThrow();
  });

  test("double bindings are rejected", () => {
    expect(() =>
      createKeymap([
        { command: "a", keys: ["Ctrl+K"] },
        { command: "b", keys: ["Ctrl+K"] },
      ]),
    ).toThrow(/both a and b/);
  });

  test("formats keys in Windows notation", () => {
    expect(formatKeys("Ctrl+Shift+s")).toBe("Ctrl+Shift+S");
    expect(formatKeys("PgDn")).toBe("PgDn");
  });
});

describe("app shortcuts", () => {
  test("tabs", () => {
    expect(keymap.resolve(key("Tab", "Tab", { ctrlKey: true }), idle)).toBe("nextTab");
    expect(keymap.resolve(key("Tab", "Tab", { ctrlKey: true, shiftKey: true }), idle)).toBe(
      "previousTab",
    );
    expect(keymap.resolve(key("3", "Digit3", { ctrlKey: true }), idle)).toBe("tab3");
    expect(keymap.resolve(key("9", "Digit9", { ctrlKey: true }), idle)).toBe("lastTab");
    expect(keymap.resolve(key("w", "KeyW", { ctrlKey: true }), typing)).toBe("closeTab");
  });

  test("zoom and rotate share keys and differ by shift", () => {
    expect(keymap.resolve(key("=", "Equal", { ctrlKey: true }), idle)).toBe("zoomIn");
    expect(keymap.resolve(key("+", "Equal", { ctrlKey: true, shiftKey: true }), idle)).toBe(
      "rotateClockwise",
    );
    expect(keymap.resolve(key("-", "Minus", { ctrlKey: true }), idle)).toBe("zoomOut");
    expect(keymap.resolve(key("0", "Digit0", { ctrlKey: true }), idle)).toBe("zoomReset");
    expect(keymap.resolve(key("\\", "Backslash", { ctrlKey: true }), idle)).toBe("toggleFit");
  });

  test("page keys do not fire while typing", () => {
    expect(keymap.resolve(key("PageDown", "PageDown"), idle)).toBe("nextPage");
    expect(keymap.resolve(key("PageDown", "PageDown"), typing)).toBeNull();
    expect(keymap.resolve(key("Home", "Home"), typing)).toBeNull();
    expect(keymap.resolve(key("v", "KeyV"), typing)).toBeNull();
    expect(keymap.resolve(key("h", "KeyH"), idle)).toBe("toolHand");
  });

  test("arrow keys belong to widgets that use them", () => {
    expect(keymap.resolve(key("ArrowDown", "ArrowDown"), idle)).toBe("lineDown");
    expect(keymap.resolve(key("ArrowDown", "ArrowDown"), inList)).toBeNull();
    expect(keymap.resolve(key("ArrowRight", "ArrowRight"), inList)).toBeNull();
  });

  test("modes use Alt+digit and browser shortcuts are swallowed", () => {
    expect(keymap.resolve(key("1", "Digit1", { altKey: true }), idle)).toBe("modeRead");
    expect(keymap.resolve(key("p", "KeyP", { ctrlKey: true }), typing)).toBe("print");
    expect(keymap.resolve(key("r", "KeyR", { ctrlKey: true }), typing)).toBe("reserved");
    expect(keymap.resolve(key("F5", "F5"), idle)).toBe("reserved");
    expect(keymap.resolve(key("F4", "F4"), idle)).toBe("toggleSidebar");
  });

  test("find keys work from the find field too", () => {
    expect(keymap.resolve(key("f", "KeyF", { ctrlKey: true }), typing)).toBe("find");
    expect(keymap.resolve(key("F3", "F3"), typing)).toBe("findNext");
    expect(keymap.resolve(key("F3", "F3", { shiftKey: true }), idle)).toBe("findPrevious");
  });

  test("unbound keys resolve to nothing", () => {
    expect(keymap.resolve(key("q", "KeyQ", { ctrlKey: true }), idle)).toBeNull();
    expect(keymap.resolve(key("j", "KeyJ"), idle)).toBeNull();
  });

  test("undo and redo leave text fields to their own undo; save works everywhere", () => {
    expect(keymap.resolve(key("z", "KeyZ", { ctrlKey: true }), idle)).toBe("undo");
    expect(keymap.resolve(key("z", "KeyZ", { ctrlKey: true }), typing)).toBeNull();
    expect(keymap.resolve(key("y", "KeyY", { ctrlKey: true }), idle)).toBe("redo");
    expect(keymap.resolve(key("Z", "KeyZ", { ctrlKey: true, shiftKey: true }), idle)).toBe("redo");
    expect(keymap.resolve(key("s", "KeyS", { ctrlKey: true }), typing)).toBe("save");
    expect(keymap.resolve(key("S", "KeyS", { ctrlKey: true, shiftKey: true }), typing)).toBe("saveAs");
  });

  test("tool letters never fire while typing", () => {
    expect(keymap.resolve(key("u", "KeyU"), idle)).toBe("toolUnderline");
    expect(keymap.resolve(key("u", "KeyU"), typing)).toBeNull();
    expect(keymap.resolve(key("h", "KeyH"), idle)).toBe("toolHand");
  });
});
