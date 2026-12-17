// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { STAMP_DEFAULTS, STAMP_MARGIN, stampCenter, stampError, stampText, unsupportedCharacter } from "./stamps";

const letter = { width: 612, height: 792 };

describe("stamp placement", () => {
  it("matches the engine: 18pt from the edges, the text kept inside", () => {
    expect(stampCenter(letter, "center", 72, 200)).toEqual({ x: 306, y: 396 });
    expect(stampCenter(letter, "topLeft", 10, 40)).toEqual({ x: STAMP_MARGIN + 20, y: STAMP_MARGIN + 5 });
    expect(stampCenter(letter, "bottomRight", 10, 40)).toEqual({ x: 612 - STAMP_MARGIN - 20, y: 792 - STAMP_MARGIN - 5 });
    expect(stampCenter(letter, "bottomCenter", 12, 40)).toEqual({ x: 306, y: 792 - STAMP_MARGIN - 6 });
  });

  it("numbers pages from the start number", () => {
    expect(stampText("Page {n} of {total}", 0, 12)).toBe("Page 1 of 12");
    expect(stampText("{n}/{total} {n}", 2, 5, 10)).toBe("12/5 12");
  });
});

describe("stamp checks", () => {
  it("accepts the defaults", () => {
    expect(stampError(STAMP_DEFAULTS.watermark)).toBeNull();
    expect(stampError(STAMP_DEFAULTS.numbers)).toBeNull();
  });

  it("says what the engine would refuse", () => {
    const base = STAMP_DEFAULTS.watermark;
    expect(stampError({ ...base, text: "  " })).toBe("Type the text to add.");
    expect(stampError({ ...base, text: "a\nb" })).toBe("Stamps are one line of text.");
    expect(stampError({ ...base, fontSize: 0 })).toMatch(/1 to 1000/);
    expect(stampError({ ...base, opacity: 1.5 })).toMatch(/opacity/);
    expect(stampError({ ...base, text: "Entwurf – Größe €" })).toBeNull();
    expect(stampError({ ...base, text: "草稿" })).toMatch(/"草"/);
  });

  it("knows the WinAnsi characters", () => {
    expect(unsupportedCharacter("Ça coûte 5 € — “ok”\t")).toBeNull();
    expect(unsupportedCharacter("Ω")).toBe("Ω");
  });
});
