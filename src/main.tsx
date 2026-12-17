// SPDX-License-Identifier: GPL-3.0-or-later
import { createRoot } from "react-dom/client";
import { useEffect, useRef, useState } from "react";
import { fitWidth } from "./fitWidth";
import { choosePdf, openDocument, closeDocument, renderPage } from "./lib/api";
import type { AppError, DocumentInfo } from "./lib/api/types";

function Pages({ doc }: { doc: DocumentInfo }) {
  const list = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const root = list.current!;
    let generation = 0;
    const visible = new Set<HTMLCanvasElement>();
    let batch = new AbortController();

    function refresh() {
      batch.abort();
      batch = new AbortController();
      const { signal } = batch;
      generation++;
      for (const canvas of visible) {
        const pageIndex = Number(canvas.dataset.page);
        const page = doc.pages[pageIndex]!;
        const scale = fitWidth(
          page.width,
          root.clientWidth,
          window.devicePixelRatio,
        );
        void renderPage(
          { docId: doc.docId, pageIndex, scale, generation },
          signal,
        )
          .then((bitmap) => {
            if (!signal.aborted) {
              canvas.width = bitmap.width;
              canvas.height = bitmap.height;
              canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
            }
            bitmap.close();
          })
          .catch((reason: AppError) => {
            if (!signal.aborted && reason.code !== "cancelled")
              setError(reason.message);
          });
      }
    }

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const canvas = entry.target as HTMLCanvasElement;
        if (entry.isIntersecting) visible.add(canvas);
        else {
          visible.delete(canvas);
          canvas.width = canvas.height = 1;
        }
      }
      refresh();
    });
    root
      .querySelectorAll("canvas")
      .forEach((canvas) => observer.observe(canvas));
    window.addEventListener("resize", refresh);
    return () => {
      batch.abort();
      observer.disconnect();
      window.removeEventListener("resize", refresh);
    };
  }, [doc]);
  return (
    <div ref={list}>
      {error && <p role="alert">{error}</p>}
      {doc.pages.map((page, index) => (
        <canvas
          key={index}
          data-page={index}
          aria-label={`Page ${index + 1}`}
          width={1}
          height={1}
          style={{
            display: "block",
            width: "100%",
            aspectRatio: `${page.width}/${page.height}`,
          }}
        />
      ))}
    </div>
  );
}

function App() {
  const [doc, setDoc] = useState<DocumentInfo>();
  const [pending, setPending] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function load(path?: string, password?: string) {
    setBusy(true);
    setError("");
    setPending(undefined);
    try {
      path = path ?? (await choosePdf()) ?? undefined;
      if (!path) return;
      const next = await openDocument(path, password);
      setDoc(next);
      if (doc) await closeDocument(doc.docId);
    } catch (reason) {
      const failure = reason as AppError;
      if (
        failure.code === "passwordRequired" ||
        failure.code === "invalidPassword"
      )
        setPending(path);
      setError(failure.message ?? String(reason));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <button disabled={busy} onClick={() => void load()}>
        Open
      </button>
      {error && <p role="alert">{error}</p>}
      {pending && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void load(
              pending,
              String(new FormData(event.currentTarget).get("password")),
            );
          }}
        >
          <input type="password" name="password" aria-label="Password" />
          <button>Unlock</button>
        </form>
      )}
      {doc && <Pages key={doc.docId} doc={doc} />}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<App />);

if (import.meta.env.VITE_RECTO_BENCH) void import("./lib/api/benchmark");
