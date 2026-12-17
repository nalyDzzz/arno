// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { formatBytes, formatPdfDate, openErrorReason, parsePdfDate } from "./format";

describe("formatBytes", () => {
  it("uses Explorer-style units", () => {
    expect(formatBytes(512)).toBe("512 bytes");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(2.4 * 1024 * 1024)).toBe("2.4 MB");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MB");
  });
});

describe("parsePdfDate", () => {
  it("reads full dates with a zone offset", () => {
    expect(parsePdfDate("D:20261217094100+01'00'")?.toISOString()).toBe("2026-12-17T08:41:00.000Z");
    expect(parsePdfDate("D:20261217094100-05'30")?.toISOString()).toBe("2026-12-17T15:11:00.000Z");
    expect(parsePdfDate("D:20261217094100Z")?.toISOString()).toBe("2026-12-17T09:41:00.000Z");
  });

  it("reads partial dates as local time", () => {
    const date = parsePdfDate("D:2026")!;
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 0, 1]);
  });

  it("returns null for other text, which is then shown as is", () => {
    expect(parsePdfDate("yesterday")).toBeNull();
    expect(formatPdfDate("yesterday")).toBe("yesterday");
    expect(formatPdfDate(undefined)).toBe("");
  });
});

describe("openErrorReason", () => {
  it("explains each open failure in one line", () => {
    expect(openErrorReason({ code: "invalidPdf", message: "" })).toBe("The file is damaged or isn't a PDF.");
    expect(openErrorReason({ code: "fileNotFound", message: "" })).toMatch(/moved, renamed or deleted/);
    expect(openErrorReason(undefined)).toMatch(/went wrong/);
  });
});
