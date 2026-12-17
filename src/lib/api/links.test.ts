// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {}, convertFileSrc: vi.fn() }));
const { externalUrl } = await import("./links");

test("only web and email links may be opened", () => {
  expect(externalUrl("https://example.org/a b")).toBe("https://example.org/a%20b");
  expect(externalUrl("http://example.org")).toBe("http://example.org/");
  expect(externalUrl("mailto:someone@example.org")).toBe("mailto:someone@example.org");
  expect(externalUrl("javascript:alert(1)")).toBeNull();
  expect(externalUrl("file:///C:/Windows/notepad.exe")).toBeNull();
  expect(externalUrl("\\\\host\\share")).toBeNull();
  expect(externalUrl("not a url")).toBeNull();
});
