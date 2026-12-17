// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { formatPdfDate, parsePdfDate, shortPdfDate } from "./dates";

describe("PDF dates", () => {
  it("reads dates with and without a zone", () => {
    expect(parsePdfDate("D:20261217143000Z")?.toISOString()).toBe("2026-12-17T14:30:00.000Z");
    expect(parsePdfDate("D:20261217143000+01'00'")?.toISOString()).toBe("2026-12-17T13:30:00.000Z");
    expect(parsePdfDate("D:2026")?.getFullYear()).toBe(2026);
    expect(parsePdfDate("yesterday")).toBeNull();
    expect(formatPdfDate("yesterday")).toBe("yesterday");
  });

  it("shortens dates for lists: time today, day this year, full date before", () => {
    const now = new Date(2026, 11, 17, 18, 0);
    expect(shortPdfDate("D:20261217143000", now, "en-US")).toBe("2:30 PM");
    expect(shortPdfDate("D:20260301090000", now, "en-US")).toBe("Mar 1");
    expect(shortPdfDate("D:20250301090000", now, "en-US")).toBe("Mar 1, 2025");
    expect(shortPdfDate("", now)).toBe("");
  });
});
