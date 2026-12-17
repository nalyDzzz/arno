// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { DocumentInfo } from "../lib/api/types";

const api = vi.hoisted(() => ({
  openDocument: vi.fn(),
  closeDocument: vi.fn(() => Promise.resolve()),
}));
vi.mock("../lib/api", () => api);

const { useTabs, onDocumentOpened, onDocumentLost } = await import("./tabs");

function doc(path: string, docId = "1"): DocumentInfo {
  return {
    docId,
    path,
    fileName: path.split("\\").pop()!,
    fileSize: 1,
    pageCount: 1,
    pages: [{ width: 612, height: 792, broken: false }],
    metadata: {},
    isEncrypted: false,
    hasForm: false,
    hasOutline: false,
    dirty: false,
    needsRepair: false,
    permissions: { annotate: true, fillForms: true, modify: true },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  api.openDocument.mockReset();
  api.closeDocument.mockClear();
  const start = { id: "start", kind: "start" as const };
  useTabs.setState({ tabs: [start], activeId: start.id, closed: [] });
});

describe("opening", () => {
  test("opening from the Start tab replaces it and loads the document", async () => {
    api.openDocument.mockImplementation((path: string) => Promise.resolve(doc(path)));
    const opened = vi.fn();
    const stop = onDocumentOpened(opened);
    useTabs.getState().openPaths(["C:\\Docs\\Lease.pdf"]);
    let state = useTabs.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0]).toMatchObject({ kind: "doc", title: "Lease", status: "opening" });
    await flush();
    state = useTabs.getState();
    expect(state.tabs[0]).toMatchObject({ status: "ready" });
    expect(opened).toHaveBeenCalledOnce();
    stop();
  });

  test("several paths open as several tabs; duplicates and open files are reused", async () => {
    api.openDocument.mockImplementation((path: string) => Promise.resolve(doc(path)));
    useTabs.getState().openPaths(["C:\\a.pdf", "C:\\b.pdf", "c:/A.PDF"]);
    await flush();
    let { tabs, activeId } = useTabs.getState();
    expect(tabs.map((tab) => tab.kind === "doc" && tab.title)).toEqual(["a", "b"]);
    expect(activeId).toBe(tabs[0]!.id);
    useTabs.getState().openPaths(["C:\\B.pdf"]);
    ({ tabs, activeId } = useTabs.getState());
    expect(tabs).toHaveLength(2);
    expect(activeId).toBe(tabs[1]!.id);
    expect(api.openDocument).toHaveBeenCalledTimes(2);
  });

  test("password required, then wrong, then right", async () => {
    api.openDocument
      .mockRejectedValueOnce({ code: "passwordRequired", message: "" })
      .mockRejectedValueOnce({ code: "invalidPassword", message: "" })
      .mockResolvedValueOnce(doc("C:\\p.pdf"));
    useTabs.getState().openPaths(["C:\\p.pdf"]);
    await flush();
    const id = useTabs.getState().activeId;
    expect(useTabs.getState().tabs[0]).toMatchObject({ status: "password", passwordError: false });
    await useTabs.getState().load(id, "wrong");
    expect(useTabs.getState().tabs[0]).toMatchObject({ status: "password", passwordError: true });
    await useTabs.getState().load(id, "recto");
    expect(useTabs.getState().tabs[0]).toMatchObject({ status: "ready", passwordError: false });
    expect(api.openDocument).toHaveBeenLastCalledWith("C:\\p.pdf", "recto");
  });

  test("other failures show in the tab", async () => {
    api.openDocument.mockRejectedValue({ code: "invalidPdf", message: "bad" });
    useTabs.getState().openPaths(["C:\\corrupt.pdf"]);
    await flush();
    expect(useTabs.getState().tabs[0]).toMatchObject({
      status: "error",
      error: { code: "invalidPdf" },
    });
  });

  test("a tab closed while opening closes the document when it arrives", async () => {
    let resolve!: (value: DocumentInfo) => void;
    api.openDocument.mockReturnValue(new Promise((r) => (resolve = r)));
    useTabs.getState().openPaths(["C:\\slow.pdf"]);
    useTabs.getState().closeTab(useTabs.getState().activeId);
    resolve(doc("C:\\slow.pdf", "9"));
    await flush();
    expect(api.closeDocument).toHaveBeenCalledWith("9");
    expect(useTabs.getState().tabs[0]!.kind).toBe("start");
  });
});

describe("closing and switching", () => {
  async function openThree() {
    api.openDocument.mockImplementation((path: string) =>
      Promise.resolve(doc(path, path.slice(3, 4))),
    );
    useTabs.getState().openPaths(["C:\\1.pdf", "C:\\2.pdf", "C:\\3.pdf"]);
    await flush();
    return useTabs.getState().tabs.map((tab) => tab.id);
  }

  test("closing calls closeDocument and activates the right neighbor", async () => {
    const [a, b, c] = await openThree();
    useTabs.getState().activate(b!);
    useTabs.getState().closeTab(b!);
    expect(api.closeDocument).toHaveBeenCalledWith("2", false);
    expect(useTabs.getState().activeId).toBe(c);
    useTabs.getState().closeTab(c!);
    expect(useTabs.getState().activeId).toBe(a);
  });

  test("closing the last document leaves a Start tab", async () => {
    const ids = await openThree();
    ids.forEach((id) => useTabs.getState().closeTab(id));
    const { tabs, activeId } = useTabs.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.kind).toBe("start");
    expect(activeId).toBe(tabs[0]!.id);
  });

  test("cycle wraps, index and last select directly", async () => {
    const [a, b, c] = await openThree();
    useTabs.getState().activate(c!);
    useTabs.getState().cycle(1);
    expect(useTabs.getState().activeId).toBe(a);
    useTabs.getState().cycle(-1);
    expect(useTabs.getState().activeId).toBe(c);
    useTabs.getState().activateIndex(1);
    expect(useTabs.getState().activeId).toBe(b);
    useTabs.getState().activateIndex(7);
    expect(useTabs.getState().activeId).toBe(b);
    useTabs.getState().activateLast();
    expect(useTabs.getState().activeId).toBe(c);
  });

  test("reopen brings back the most recently closed file", async () => {
    const [, b] = await openThree();
    useTabs.getState().closeTab(b!);
    useTabs.getState().reopenClosed();
    const last = useTabs.getState().tabs.at(-1)!;
    expect(last.kind === "doc" && last.path).toBe("C:\\2.pdf");
    expect(useTabs.getState().closed).toEqual([]);
  });

  test("tabs can be reordered", async () => {
    const [a, b, c] = await openThree();
    useTabs.getState().moveTab(c!, 0);
    expect(useTabs.getState().tabs.map((tab) => tab.id)).toEqual([c, a, b]);
  });

  test("new Start tabs append and activate", () => {
    useTabs.getState().newStartTab();
    const { tabs, activeId } = useTabs.getState();
    expect(tabs).toHaveLength(2);
    expect(activeId).toBe(tabs[1]!.id);
  });
});

describe("lost documents", () => {
  test("a tab whose document the engine dropped reopens it under a new id", async () => {
    api.openDocument
      .mockResolvedValueOnce(doc("C:\\r.pdf", "1"))
      .mockResolvedValueOnce(doc("C:\\r.pdf", "2"));
    const lost = vi.fn();
    const stop = onDocumentLost(lost);
    useTabs.getState().openPaths(["C:\\r.pdf"]);
    await flush();
    const id = useTabs.getState().activeId;
    useTabs.getState().recoverDocument("1");
    expect(lost).toHaveBeenCalledWith(expect.objectContaining({ id }), "1");
    expect(useTabs.getState().tabs[0]).toMatchObject({ status: "opening", doc: undefined });
    await flush();
    expect(useTabs.getState().tabs[0]).toMatchObject({ id, status: "ready", doc: { docId: "2" } });
    // Late errors for the old id change nothing.
    useTabs.getState().recoverDocument("1");
    expect(api.openDocument).toHaveBeenCalledTimes(2);
    stop();
  });

  test("a tab that loses its document again right away shows an error instead of looping", async () => {
    api.openDocument
      .mockResolvedValueOnce(doc("C:\\s.pdf", "5"))
      .mockResolvedValueOnce(doc("C:\\s.pdf", "6"));
    useTabs.getState().openPaths(["C:\\s.pdf"]);
    await flush();
    useTabs.getState().recoverDocument("5");
    await flush();
    useTabs.getState().recoverDocument("6");
    expect(useTabs.getState().tabs[0]).toMatchObject({ status: "error", doc: undefined });
    expect(api.openDocument).toHaveBeenCalledTimes(2);
  });
});

describe("unsaved changes and recovery copies", () => {
  test("a forced close tells the engine to drop unsaved changes", async () => {
    api.openDocument.mockImplementation((path: string) => Promise.resolve(doc(path, "7")));
    useTabs.getState().openPaths(["C:\\a.pdf"]);
    await flush();
    const id = useTabs.getState().activeId;
    await useTabs.getState().closeTab(id, true);
    expect(api.closeDocument).toHaveBeenCalledWith("7", true);
  });

  test("a recovery copy opens in its own tab under its original's name", async () => {
    api.openDocument.mockImplementation((path: string) => Promise.resolve(doc(path, "9")));
    const info = { recoveryPath: "C:\\data\\Recto-recovery-Lease-abcdefghijklmnop.pdf", originalPath: "D:\\Lease.pdf" };
    useTabs.getState().openRecovered(info, "Lease");
    await flush();
    const tab = useTabs.getState().tabs.find((item) => item.kind === "doc")!;
    expect(tab).toMatchObject({ title: "Lease", path: info.recoveryPath, recovered: info, status: "ready" });
    expect(useTabs.getState().tabs).toHaveLength(1);
    // Save as moved it: it is an ordinary document now.
    useTabs.getState().updateDoc(tab.id, { path: "D:\\Lease.pdf", fileName: "Lease.pdf", fileSize: 10 });
    const saved = useTabs.getState().tabs.find((item) => item.id === tab.id);
    expect(saved).toMatchObject({ path: "D:\\Lease.pdf", title: "Lease", recovered: undefined });
    expect(saved?.kind === "doc" && saved.doc?.fileSize).toBe(10);
    // Closing it does not offer the recovery copy for Reopen closed tab.
    await useTabs.getState().closeTab(tab.id);
    expect(useTabs.getState().closed).toEqual(["D:\\Lease.pdf"]);
  });
});
