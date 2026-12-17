// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test, vi } from "vitest";
import { renderUrl } from "./index";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string, protocol: string) =>
    `http://${protocol}.localhost/${path}`,
}));

test("renders use the WebView2 origin and include tile coordinates in device pixels", () => {
  const job = { docId: "3", pageIndex: 7, scale: 1.25, generation: 19 };
  const url = "http://recto.localhost/render/3/7?scale=1.25&gen=19";
  expect(renderUrl(job)).toBe(url);
  expect(
    renderUrl({ ...job, tile: { x: 0, y: 64, width: 40, height: 32 } }),
  ).toBe(url + "&x=0&y=64&w=40&h=32");
});
