// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test, vi } from "vitest";

vi.mock("../lib/api", () => ({ listRecoveryFiles: vi.fn(async () => []) }));
vi.mock("../lib/api/persist", () => ({ readValue: vi.fn(async () => undefined), writeValue: vi.fn(async () => {}) }));
vi.mock("../lib/api/dialogs", () => ({ chooseSavePath: vi.fn() }));

const { recoveryOffers } = await import("./recovery");
const { recoveredStem } = await import("../lib/api/recovery");

const dir = "C:\\Users\\me\\AppData\\Roaming\\dev.recto.desktop\\recovery\\";
const copy = (stem: string) => `${dir}Recto-recovery-${stem}-AbCdEfGhIjKlMnOp.pdf`;

const file = (path: string) => ({ path, fileName: path.slice(dir.length), size: 100, modified: "2026-12-17T20:00:00Z" });

describe("recovery offers", () => {
  test("the copy's name gives back the original's name", () => {
    expect(recoveredStem(copy("Lease 4B"))).toBe("Lease 4B");
    expect(recoveredStem(copy("a-b-c"))).toBe("a-b-c");
  });

  test("originals are found among unsaved documents first, then recent files", () => {
    const offers = recoveryOffers(
      [copy("Lease"), copy("Report"), copy("Unknown")].map(file),
      ["D:\\Contracts\\Lease.pdf"],
      ["E:\\Old\\Lease.pdf", "C:\\Docs\\Report.PDF"],
    );
    expect(offers).toMatchObject([
      { path: copy("Lease"), title: "Lease", originalPath: "D:\\Contracts\\Lease.pdf" },
      { path: copy("Report"), title: "Report", originalPath: "C:\\Docs\\Report.PDF" },
      { path: copy("Unknown"), title: "Unknown", originalPath: undefined },
    ]);
  });

  test("long names match on the first 60 characters, as the engine cuts them", () => {
    const long = "x".repeat(80);
    const offers = recoveryOffers([copy("x".repeat(60))].map(file), [`D:\\${long}.pdf`], []);
    expect(offers[0]!.originalPath).toBe(`D:\\${long}.pdf`);
  });

  test("keeps known source paths and recovery metadata", () => {
    const item = { ...file(copy("Lease")), originalPath: "D:/Lease.pdf" };
    expect(recoveryOffers([item], [], ["E:/Lease.pdf"])).toEqual([{ ...item, title: "Lease" }]);
  });

  test("discarded copies and other files are not offered", () => {
    const offers = recoveryOffers(
      [copy("Lease"), `${dir}notes.txt`, copy("Report")].map(file),
      [],
      [],
      [copy("Lease").toLowerCase()],
    );
    expect(offers.map((offer) => offer.title)).toEqual(["Report"]);
  });
});
