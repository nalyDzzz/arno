// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, test } from "vitest";
import {
  MAX_RECENT,
  findRecent,
  formatOpened,
  groupRecents,
  sanitizeRecents,
  useRecents,
} from "./recents";
import { clampSidebarWidth, sanitizeSettings, settingsSnapshot, useSettings } from "./settings";
import { rotate } from "./views";

beforeEach(() => useRecents.setState({ files: [], missing: {} }));

describe("recent files", () => {
  test("opening moves a file to the front and keeps its pin and view", () => {
    const store = useRecents.getState();
    store.recordOpen("C:\\a.pdf", 3, 1);
    store.recordOpen("C:\\b.pdf", 5, 2);
    useRecents.getState().togglePin("C:\\A.pdf");
    useRecents.getState().setView("C:\\a.pdf", { lastPage: 2, zoom: 1.5, fit: null });
    useRecents.getState().recordOpen("c:/a.pdf", 3, 3);
    const files = useRecents.getState().files;
    expect(files.map((f) => f.path)).toEqual(["c:/a.pdf", "C:\\b.pdf"]);
    expect(files[0]).toMatchObject({ pinned: true, lastPage: 2, zoom: 1.5, lastOpened: 3 });
  });

  test("keeps pinned files and the newest unpinned ones", () => {
    const store = useRecents.getState();
    store.recordOpen("C:\\pinned.pdf", 1, 0);
    useRecents.getState().togglePin("C:\\pinned.pdf");
    for (let i = 0; i < MAX_RECENT + 5; i++) useRecents.getState().recordOpen(`C:\\${i}.pdf`, 1, i + 1);
    const files = useRecents.getState().files;
    expect(files.filter((f) => !f.pinned)).toHaveLength(MAX_RECENT);
    expect(findRecent(files, "c:\\PINNED.pdf")).toBeDefined();
    expect(findRecent(files, "C:\\0.pdf")).toBeUndefined();
  });

  test("missing marks clear when a file opens again", () => {
    useRecents.getState().setMissing("C:\\gone.pdf", true);
    expect(useRecents.getState().missing).toEqual({ "c:\\gone.pdf": true });
    useRecents.getState().recordOpen("C:\\gone.pdf", 1);
    expect(useRecents.getState().missing).toEqual({});
  });

  test("groups by pin and filters by name or folder", () => {
    const files = sanitizeRecents([
      { path: "D:\\Reports\\Retrofit study.pdf", lastOpened: 3, pinned: true },
      { path: "C:\\Users\\me\\Invoice 118.pdf", lastOpened: 2 },
      { path: "C:\\Users\\me\\Lease.pdf", lastOpened: 5 },
    ]);
    const all = groupRecents(files, "");
    expect(all.pinned.map((f) => f.path)).toEqual(["D:\\Reports\\Retrofit study.pdf"]);
    expect(all.recent.map((f) => f.path)).toEqual([
      "C:\\Users\\me\\Lease.pdf",
      "C:\\Users\\me\\Invoice 118.pdf",
    ]);
    expect(groupRecents(files, "reports").pinned).toHaveLength(1);
    expect(groupRecents(files, "INVOICE").recent).toHaveLength(1);
    expect(groupRecents(files, "zzz")).toEqual({ pinned: [], recent: [] });
  });

  test("sanitizing drops junk, duplicates and foreign thumbnails", () => {
    const files = sanitizeRecents([
      null,
      { path: 3 },
      { path: "C:\\x.pdf", thumb: "javascript:alert(1)", fit: "bogus", rotation: 45 },
      { path: "c:\\X.pdf" },
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "C:\\x.pdf", thumb: undefined, fit: null });
    expect(files[0]!.rotation).toBeUndefined();
    expect(sanitizeRecents("nope")).toEqual([]);
  });

  test("dates read as people say them", () => {
    const now = new Date(2026, 11, 17, 15, 0).getTime();
    expect(formatOpened(new Date(2026, 11, 17, 9, 41).getTime(), now, "en-GB")).toBe(
      "Today, 09:41",
    );
    expect(formatOpened(new Date(2026, 11, 16, 23, 0).getTime(), now, "en-GB")).toBe("Yesterday");
    expect(formatOpened(new Date(2026, 11, 14).getTime(), now, "en-GB")).toBe("Monday");
    expect(formatOpened(new Date(2026, 11, 3).getTime(), now, "en-GB")).toBe("3 Dec 2026");
  });
});

describe("settings and view helpers", () => {
  test("settings from disk are validated", () => {
    expect(
      sanitizeSettings({ theme: "dark", sidebarWidth: 9999, darkPages: true, highlightFields: true }),
    ).toEqual({
      commentAuthor: "",
      authorTipShown: false,
      theme: "dark",
      sidebarWidth: 400,
      darkPages: true,
      highlightFields: true,
    });
    expect(sanitizeSettings(null)).toEqual({
      commentAuthor: "",
      authorTipShown: false,
      theme: "system",
      sidebarWidth: 216,
      darkPages: false,
      highlightFields: false,
    });
    expect(sanitizeSettings({ commentAuthor: "Legacy Windows Name" }).commentAuthor).toBe("");
    expect(clampSidebarWidth(100)).toBe(168);
  });

  test("only typed names persist and the anonymous comment tip is claimed once", () => {
    const { hydrate, claimAuthorTip, setCommentAuthor } = useSettings.getState();
    hydrate(null);
    expect(useSettings.getState().commentAuthor).toBe("");
    setCommentAuthor("Sam");
    expect(claimAuthorTip()).toBe(false);
    expect(sanitizeSettings(settingsSnapshot(useSettings.getState())).commentAuthor).toBe("Sam");
    setCommentAuthor("  ");
    expect(claimAuthorTip()).toBe(true);
    expect(claimAuthorTip()).toBe(false);
    hydrate(settingsSnapshot(useSettings.getState()));
    expect(claimAuthorTip()).toBe(false);
  });

  test("rotation wraps in both directions", () => {
    expect(rotate(270, 1)).toBe(0);
    expect(rotate(0, -1)).toBe(270);
    expect(rotate(90, 1)).toBe(180);
  });
});
