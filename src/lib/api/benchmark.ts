// SPDX-License-Identifier: GPL-3.0-or-later
import { invoke } from "@tauri-apps/api/core";
import { closeDocument, openDocument, renderUrl } from "./index";

async function decodeRgba(response: Response) {
  const width = Number(response.headers.get("X-Width"));
  const height = Number(response.headers.get("X-Height"));
  const bytes = new Uint8ClampedArray(await response.arrayBuffer());
  return createImageBitmap(new ImageData(bytes, width, height));
}

async function benchmark() {
  const doc = await openDocument(import.meta.env.VITE_RECTO_BENCH);
  const canvas = document.createElement("canvas");
  document.body.replaceChildren(canvas);
  const ctx = canvas.getContext("2d")!;
  const samples = [];
  let generation = 0;
  for (const scale of [2, 3]) {
    canvas.width = 612 * scale;
    canvas.height = 792 * scale;
    for (let round = 0; round < 23; round++) {
      for (const format of round % 2 === 0
        ? ["rgba", "png"]
        : ["png", "rgba"]) {
        const url = renderUrl({
          docId: doc.docId,
          pageIndex: 0,
          generation: ++generation,
          scale,
        });
        const accept =
          format === "png" ? "image/png" : "application/octet-stream";
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const start = performance.now();
        const response = await fetch(url, { headers: { Accept: accept } });
        if (!response.ok) throw await response.json();
        if (response.headers.get("Content-Type") !== accept)
          throw Error("Unexpected response type");
        const bitmap =
          format === "png"
            ? await createImageBitmap(await response.blob())
            : await decodeRgba(response);
        ctx.drawImage(bitmap, 0, 0);
        const pixel = ctx.getImageData(80 * scale, 79 * scale, 1, 1).data;
        const total = performance.now() - start;
        if (
          bitmap.width !== canvas.width ||
          bitmap.height !== canvas.height ||
          pixel[0]! < 180 ||
          pixel[2]! > 75 ||
          pixel[3] !== 255
        )
          throw Error("Incorrect page pixels");
        bitmap.close();
        const render = Number(response.headers.get("X-Render-Us")) / 1000;
        const encode = Number(response.headers.get("X-Encode-Us")) / 1000;
        const bytes = Number(response.headers.get("X-Bytes"));
        if (!render || !bytes || (format === "png" && !encode))
          throw Error("Missing timings");
        if (round >= 3)
          samples.push({
            scale,
            format,
            bytes,
            render,
            encode,
            client: total - render - encode,
            total,
          });
      }
    }
  }
  await closeDocument(doc.docId);
  return { userAgent: navigator.userAgent, samples };
}

void benchmark()
  .catch((error) => ({
    error: String(error),
    detail: error?.message,
    origin: location.origin,
  }))
  .then((report) => invoke("record_samples", { report }));
