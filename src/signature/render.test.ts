// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { backgroundThreshold, fontShorthand, scriptFonts } from "./render";

describe("signature rendering choices", () => {
  it("offers installed Windows handwriting fonts, best first, at most four", () => {
    const installed = new Set(["Ink Free", "Segoe Script", "Gabriola", "Mistral", "Brush Script MT"]);
    const fonts = scriptFonts((family) => installed.has(family));
    expect(fonts.map((font) => font.label)).toEqual(["Segoe Script", "Ink Free", "Brush Script MT", "Mistral"]);
    expect(fonts[0]!.family).toBe('"Segoe Script", cursive');
  });

  it("falls back to generic faces when no handwriting font is installed", () => {
    const fonts = scriptFonts(() => false);
    expect(fonts.map((font) => font.label)).toEqual(["Handwriting", "Italic serif"]);
    expect(fontShorthand(fonts[1]!, 40)).toBe("italic 40px Georgia, serif");
    expect(fontShorthand(fonts[0]!, 40)).toBe("40px cursive");
  });

  it("maps background removal strength to a brightness threshold", () => {
    expect(backgroundThreshold(0)).toBe(255);
    expect(backgroundThreshold(40)).toBe(207);
    expect(backgroundThreshold(100)).toBe(135);
    expect(backgroundThreshold(500)).toBe(135);
  });
});
