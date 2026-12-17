// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { FormField } from "../lib/api/types";
import {
  displayValue,
  editFontSize,
  fitText,
  isFillable,
  nextTabStop,
  pageTabStops,
  radioGroup,
  toggledValue,
  boxLabel,
} from "./fields";

function field(id: string, x: number, y: number, extra: Partial<FormField> = {}): FormField {
  return {
    id,
    name: id,
    rect: { x, y, width: 100, height: 20 },
    kind: "text",
    value: "",
    options: [],
    readOnly: false,
    required: false,
    multiline: false,
    ...extra,
  };
}

describe("form tab order", () => {
  it("visits a page in rows, top to bottom and left to right", () => {
    const fields = [
      field("city", 300, 102),
      field("name", 40, 60),
      field("street", 40, 100),
      field("zip", 450, 98),
    ];
    expect(pageTabStops(fields).map((f) => f.id)).toEqual(["name", "street", "city", "zip"]);
  });

  it("skips read-only fields, buttons and signature fields", () => {
    const fields = [
      field("a", 0, 0),
      field("locked", 0, 30, { readOnly: true }),
      field("submit", 0, 60, { kind: "button" }),
      field("sign", 0, 90, { kind: "signature" }),
      field("b", 0, 120, { kind: "checkbox" }),
    ];
    expect(pageTabStops(fields).map((f) => f.id)).toEqual(["a", "b"]);
    expect(isFillable({ kind: "unknown", readOnly: false })).toBe(false);
  });

  it("makes a radio group one stop, at its checked button", () => {
    const fields = [
      field("yes", 0, 0, { kind: "radio", groupId: "g" }),
      field("no", 120, 0, { kind: "radio", groupId: "g", checked: true }),
      field("after", 0, 40),
    ];
    expect(pageTabStops(fields).map((f) => f.id)).toEqual(["no", "after"]);
    expect(radioGroup(fields, "g").map((f) => f.id)).toEqual(["yes", "no"]);
  });

  it("moves across pages, skips pages without fields and wraps around", async () => {
    const pages: Record<number, FormField[]> = {
      0: [field("a", 0, 0), field("b", 0, 40)],
      1: [],
      2: [field("c", 0, 0)],
    };
    const loaded: number[] = [];
    const fieldsOn = async (page: number) => {
      loaded.push(page);
      return pages[page] ?? null;
    };
    expect(await nextTabStop(3, { page: 0, id: "a" }, false, fieldsOn)).toEqual({ page: 0, id: "b" });
    expect(await nextTabStop(3, { page: 0, id: "b" }, false, fieldsOn)).toEqual({ page: 2, id: "c" });
    expect(await nextTabStop(3, { page: 2, id: "c" }, false, fieldsOn)).toEqual({ page: 0, id: "a" });
    expect(await nextTabStop(3, { page: 0, id: "a" }, true, fieldsOn)).toEqual({ page: 2, id: "c" });
    expect(await nextTabStop(3, { page: 2, id: "c" }, true, fieldsOn)).toEqual({ page: 0, id: "b" });
    expect(loaded).toContain(1);
  });

  it("leaves a radio group from any of its buttons", async () => {
    const fields = [
      field("yes", 0, 0, { kind: "radio", groupId: "g", checked: true }),
      field("no", 120, 0, { kind: "radio", groupId: "g" }),
      field("after", 0, 40),
    ];
    const fieldsOn = async () => fields;
    expect(await nextTabStop(1, { page: 0, id: "no", groupId: "g" }, false, fieldsOn)).toEqual({ page: 0, id: "after" });
    expect(await nextTabStop(1, { page: 0, id: "after" }, true, fieldsOn)).toEqual({ page: 0, id: "yes" });
  });

  it("finds nothing in a document without fillable fields", async () => {
    expect(await nextTabStop(2, { page: 0, id: "x" }, false, async () => [])).toBeNull();
  });
});

describe("form values", () => {
  it("toggles a checkbox between its export value and Off", () => {
    expect(toggledValue({ kind: "checkbox", checked: false, exportValue: "Yes" })).toBe("Yes");
    expect(toggledValue({ kind: "checkbox", checked: true, exportValue: "Yes" })).toBe("Off");
    // PDFium sometimes omits the unchecked export state: the engine resolves "On".
    expect(toggledValue({ kind: "checkbox", checked: false })).toBe("On");
  });

  it("selects a radio button's own value, even when already checked", () => {
    expect(toggledValue({ kind: "radio", checked: true, exportValue: "Blue" })).toBe("Blue");
    expect(toggledValue({ kind: "radio", checked: false, exportValue: "Red" })).toBe("Red");
  });

  it("cuts text to the field's maximum length by characters", () => {
    expect(fitText("Recto", 3)).toBe("Rec");
    expect(fitText("Recto")).toBe("Recto");
    expect(fitText("ab😀cd", 3)).toBe("ab😀");
  });

  it("sizes editing text to the field", () => {
    expect(editFontSize({ rect: { x: 0, y: 0, width: 100, height: 30 }, multiline: false })).toBe(12);
    expect(editFontSize({ rect: { x: 0, y: 0, width: 100, height: 12 }, multiline: false })).toBeCloseTo(8.4);
    expect(editFontSize({ rect: { x: 0, y: 0, width: 100, height: 4 }, multiline: false })).toBe(6);
    expect(editFontSize({ rect: { x: 0, y: 0, width: 100, height: 120 }, multiline: true })).toBe(12);
  });

  it("names radio buttons by value, or by place when PDFium reports only On", () => {
    const fields = [
      field("sun", 0, 0, { kind: "radio", groupId: "g", name: "weather", exportValue: "sun", checked: true }),
      field("rain", 50, 0, { kind: "radio", groupId: "g", name: "weather", exportValue: "On" }),
      field("fog", 100, 0, { kind: "radio", groupId: "g", name: "weather" }),
      field("ok", 0, 40, { kind: "checkbox", name: "confirm" }),
    ];
    expect(fields.map((item) => boxLabel(item, fields))).toEqual([
      "weather: sun",
      "weather: option 2 of 3",
      "weather: option 3 of 3",
      "confirm",
    ]);
  });

  it("shows a choice's label", () => {
    const options = [
      { value: "us", label: "United States" },
      { value: "fr", label: "France" },
    ];
    expect(displayValue({ value: "fr", options })).toBe("France");
    expect(displayValue({ value: "free text", options })).toBe("free text");
  });
});
