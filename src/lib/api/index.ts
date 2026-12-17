// SPDX-License-Identifier: GPL-3.0-or-later
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type { DocId, DocumentInfo, RenderRequest } from "./types";

export function choosePdf() {
  return open({
    multiple: false,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
}

export function openDocument(path: string, password?: string) {
  return invoke<DocumentInfo>("openDocument", { path, password });
}

export function closeDocument(docId: DocId) {
  return invoke<void>("closeDocument", { docId });
}

export function renderUrl({
  docId,
  pageIndex,
  scale,
  generation,
  tile,
}: RenderRequest) {
  const params = new URLSearchParams({
    scale: String(scale),
    gen: String(generation),
  });
  if (tile) {
    params.set("x", String(tile.x));
    params.set("y", String(tile.y));
    params.set("w", String(tile.width));
    params.set("h", String(tile.height));
  }
  return `${convertFileSrc("render", "recto")}/${encodeURIComponent(docId)}/${pageIndex}?${params}`;
}

export async function decodeRgba(response: Response) {
  const width = Number(response.headers.get("X-Width"));
  const height = Number(response.headers.get("X-Height"));
  const bytes = new Uint8ClampedArray(await response.arrayBuffer());
  return createImageBitmap(new ImageData(bytes, width, height));
}

export async function renderPage(request: RenderRequest, signal?: AbortSignal) {
  const response = await fetch(renderUrl(request), { signal });
  if (!response.ok) throw await response.json();
  return decodeRgba(response);
}
