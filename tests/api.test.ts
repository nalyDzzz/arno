// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, test, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  choosePdf,
  getPageLinks,
  getPageText,
  openDocument,
  renderPage,
  startSearch,
} from "../src/lib/api";
import type { SearchEvent } from "../src/lib/api/types";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: () => "http://recto.localhost/render",
  Channel: class {
    constructor(public onmessage: (event: SearchEvent) => void) {}
  },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const job = { docId: "1", pageIndex: 0, generation: 2, scale: 1 };

test("all API rejections become AppError values", async () => {
  const internal = { code: "internal", message: expect.any(String) };
  vi.mocked(invoke)
    .mockRejectedValueOnce("disconnected")
    .mockRejectedValueOnce({ code: "other", message: "unexpected" });
  await expect(openDocument("a")).rejects.toEqual({
    ...internal,
    message: "disconnected",
  });
  await expect(openDocument("b")).rejects.toEqual({
    ...internal,
    message: "unexpected",
  });
  vi.mocked(open).mockRejectedValueOnce(new Error("dialog"));
  await expect(choosePdf()).rejects.toEqual(internal);
  const stale = { code: "cancelled", message: "superseded" };
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("network"))
    .mockResolvedValueOnce(new Response("not JSON", { status: 500 }))
    .mockResolvedValueOnce(new Response("pixels"))
    .mockResolvedValueOnce(Response.json(stale, { status: 409 }))
    .mockRejectedValueOnce(new DOMException("stopped", "AbortError"));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn().mockRejectedValue(new Error("decode")),
  );
  await expect(renderPage(job)).rejects.toEqual({
    ...internal,
    message: "network",
  });
  await expect(renderPage(job)).rejects.toEqual(internal);
  await expect(renderPage(job)).rejects.toEqual({
    ...internal,
    message: "decode",
  });
  await expect(renderPage(job)).rejects.toEqual(stale);
  await expect(renderPage(job)).rejects.toEqual({
    code: "cancelled",
    message: "stopped",
  });
});

test("text and links forward the view generation", async () => {
  const args = { docId: "1", pageIndex: 3, view: "thumbs", generation: 7 };
  await getPageText("1", 3, "thumbs", 7);
  await getPageLinks("1", 3, "thumbs", 7);
  expect(invoke).toHaveBeenCalledWith("getPageText", args);
  expect(invoke).toHaveBeenCalledWith("getPageLinks", args);
});

test("a replaced search stops forwarding events and cleanup becomes a no-op", async () => {
  const onEvent = vi.fn();
  vi.mocked(invoke).mockResolvedValue("1");
  const stop = startSearch(
    "1",
    "e",
    { wholeWord: false, matchCase: false },
    onEvent,
    vi.fn(),
  );
  const args = vi.mocked(invoke).mock.calls[0]![1] as {
    onEvent: { onmessage: (e: SearchEvent) => void };
  };
  args.onEvent.onmessage({ kind: "cancelled" });
  args.onEvent.onmessage({ kind: "done", totalHits: 1, truncated: false });
  stop();
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(onEvent).toHaveBeenCalledExactlyOnceWith({ kind: "cancelled" });
});
