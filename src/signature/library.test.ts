// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { dataUrlBytes, persistedSignatures, sanitizeSignatures, signatureName, type SavedSignature } from "./library";

const png = "data:image/png;base64,iVBORw0KGgo=";

function saved(id: string, kind: SavedSignature["kind"] = "signature", extra: Partial<SavedSignature> = {}): SavedSignature {
  return { id, kind, dataUrl: png, width: 300, height: 100, created: "2026-12-17T10:00:00Z", ...extra };
}

describe("saved signatures", () => {
  it("names signatures by kind, oldest first, so a new one doesn't rename the others", () => {
    // The library keeps the newest first.
    const items = [saved("c"), saved("i", "initials"), saved("b"), saved("a")];
    expect(items.map((item) => signatureName(item, items))).toEqual([
      "Signature 3",
      "Initials",
      "Signature 2",
      "Signature 1",
    ]);
    const more = [saved("d"), ...items];
    expect(signatureName(items[2]!, more)).toBe("Signature 2");
    expect(signatureName(saved("x"), [saved("x")])).toBe("Signature");
  });

  it("keeps only valid PNG entries from settings", () => {
    const items = sanitizeSignatures([
      saved("ok"),
      { ...saved("jpeg"), dataUrl: "data:image/jpeg;base64,AAAA" },
      { ...saved("flat"), height: 0 },
      { ...saved("kind"), kind: "stamp" },
      null,
      "text",
    ]);
    expect(items.map((item) => item.id)).toEqual(["ok"]);
    expect(sanitizeSignatures({ not: "a list" })).toEqual([]);
  });

  it("never writes this session's signatures to disk", () => {
    const items = [saved("a"), saved("b", "signature", { temporary: true }), saved("c", "initials")];
    expect(persistedSignatures(items).map((item) => item.id)).toEqual(["a", "c"]);
  });

  it("decodes a data URL to the PNG's bytes", () => {
    expect([...dataUrlBytes(png).slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });
});
