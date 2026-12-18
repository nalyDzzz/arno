// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { QUIET_FOCUS, focusQuietly } from "./focus";

/** Just enough of an element and its document for focusQuietly (tests run without a DOM). */
function fakeRegion() {
  const doc = { activeElement: null as unknown, focused: true, hasFocus: () => doc.focused };
  const attributes = new Map<string, string>();
  const listeners = new Set<EventListener>();
  const element = {
    ownerDocument: doc,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    hasAttribute: (name: string) => attributes.has(name),
    addEventListener: (_type: string, listener: EventListener) => listeners.add(listener),
    removeEventListener: (_type: string, listener: EventListener) => listeners.delete(listener),
    focusCalls: [] as (FocusOptions | undefined)[],
    focus(options?: FocusOptions) {
      element.focusCalls.push(options);
      doc.activeElement = element;
    },
    blur() {
      if (doc.focused) doc.activeElement = null;
      for (const listener of [...listeners]) listener({ currentTarget: element } as unknown as Event);
    },
    listeners,
  };
  return { element, doc };
}

const asElement = (fake: ReturnType<typeof fakeRegion>["element"]) => fake as unknown as HTMLElement;

describe("focusQuietly", () => {
  it("focuses without scrolling and marks the focus as quiet", () => {
    const { element } = fakeRegion();
    focusQuietly(asElement(element));
    expect(element.focusCalls).toEqual([{ preventScroll: true }]);
    expect(element.hasAttribute(QUIET_FOCUS)).toBe(true);
  });

  it("drops the mark when focus moves elsewhere, so Tab back shows the ring", () => {
    const { element } = fakeRegion();
    focusQuietly(asElement(element));
    element.blur();
    expect(element.hasAttribute(QUIET_FOCUS)).toBe(false);
    expect(element.listeners.size).toBe(0);
  });

  it("keeps the mark while the window is inactive", () => {
    const { element, doc } = fakeRegion();
    focusQuietly(asElement(element));
    doc.focused = false;
    element.blur();
    expect(element.hasAttribute(QUIET_FOCUS)).toBe(true);
    doc.focused = true;
    element.blur();
    expect(element.hasAttribute(QUIET_FOCUS)).toBe(false);
  });

  it("leaves an already focused region alone", () => {
    const { element, doc } = fakeRegion();
    doc.activeElement = element;
    focusQuietly(asElement(element));
    expect(element.focusCalls).toEqual([]);
    expect(element.hasAttribute(QUIET_FOCUS)).toBe(false);
  });

  it("registers one blur listener however often it runs", () => {
    const { element, doc } = fakeRegion();
    focusQuietly(asElement(element));
    doc.activeElement = null;
    focusQuietly(asElement(element));
    expect(element.listeners.size).toBe(1);
  });

  it("ignores a missing element", () => {
    expect(() => focusQuietly(null)).not.toThrow();
  });
});
