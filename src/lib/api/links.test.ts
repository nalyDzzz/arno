// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {}, convertFileSrc: vi.fn() }));
const { externalLink, externalUrl, visibleUri } = await import("./links");

test("only web and email links may be opened", () => {
  expect(externalUrl("https://example.org/a b")).toBe("https://example.org/a%20b");
  expect(externalUrl("http://example.org")).toBe("http://example.org/");
  expect(externalUrl("mailto:someone@example.org")).toBe("mailto:someone@example.org");
  expect(externalUrl("javascript:alert(1)")).toBeNull();
  expect(externalUrl("file:///C:/Windows/notepad.exe")).toBeNull();
  expect(externalUrl("\\\\host\\share")).toBeNull();
  expect(externalUrl("not a url")).toBeNull();
});

test("the dialog gets the normalized URL and its host, never look-alike text", () => {
  expect(externalLink("https://user@example.org:8443/path")).toEqual({
    url: "https://user@example.org:8443/path",
    target: "example.org:8443",
    mail: false,
  });
  // IDN hosts appear in punycode, so a Cyrillic look-alike is visible.
  expect(externalLink("https://ex\u0430mple.org/")?.target).toBe("xn--exmple-4nf.org");
  expect(externalLink("mailto:a%20b@example.org?subject=Hi")).toMatchObject({
    target: "a b@example.org",
    mail: true,
  });
  // A percent-encoded override stays encoded in the address shown.
  expect(externalLink("mailto:%E2%80%AEgro.elpmaxe@a")?.target).toBe("%E2%80%AEgro.elpmaxe@a");
  expect(externalLink("mailto:%E0%A4%A@a")?.target).toBe("%E0%A4%A@a");
});

test("links with control or bidi characters are refused and shown escaped", () => {
  expect(externalLink("https://example.org/\u202Egpj.exe")).toBeNull();
  expect(externalLink("https://exa\u200Bmple.org")).toBeNull();
  expect(externalLink("https://example.org/\u0007")).toBeNull();
  expect(externalLink("https:")).toBeNull();
  expect(visibleUri("https://a.org/\u202Etxt")).toBe("https://a.org/\\u{202e}txt");
});
