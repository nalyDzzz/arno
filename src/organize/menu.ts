// SPDX-License-Identifier: GPL-3.0-or-later
// Organize items of the `⋯` menu: the jobs and stamps that don't fit in the
// toolbar (DESIGN.md decisions log).
import type { MenuEntry } from "../components/Menu";
import { asAppError } from "../lib/api";
import { chooseImages } from "../lib/api/organize";
import type { DocumentInfo } from "../lib/api/types";
import { editErrorText } from "../document/errorText";
import { showToast } from "../stores/toasts";
import { organizeBlock } from "./permissions";
import { useOrganize } from "./store";

async function startImagesToPdf(tabId: string) {
  try {
    const paths = await chooseImages();
    if (paths.length) useOrganize.getState().openDialog({ kind: "imagesToPdf", tabId, paths });
  } catch (error) {
    showToast({ kind: "error", text: editErrorText(asAppError(error), "import") });
  }
}

export function organizeMenuItems(tabId: string, doc: DocumentInfo): MenuEntry[] {
  const { openDialog } = useOrganize.getState();
  const output = Boolean(organizeBlock(doc, "output"));
  const stamps = Boolean(organizeBlock(doc, "stamps"));
  return [
    { type: "separator", id: "s-organize" },
    { id: "merge", label: "Merge files…", disabled: output, onSelect: () => openDialog({ kind: "merge", tabId, paths: [] }) },
    { id: "images-to-pdf", label: "Images to PDF…", onSelect: () => void startImagesToPdf(tabId) },
    {
      id: "export-images",
      label: "Export pages as images…",
      disabled: output,
      onSelect: () => openDialog({ kind: "exportImages", tabId }),
    },
    { type: "separator", id: "s-stamps" },
    {
      id: "watermark",
      label: "Add watermark…",
      disabled: stamps,
      onSelect: () => openDialog({ kind: "stamp", tabId, stamp: "watermark" }),
    },
    {
      id: "header",
      label: "Add header or footer…",
      disabled: stamps,
      onSelect: () => openDialog({ kind: "stamp", tabId, stamp: "header" }),
    },
    {
      id: "numbers",
      label: "Add page numbers…",
      disabled: stamps,
      onSelect: () => openDialog({ kind: "stamp", tabId, stamp: "numbers" }),
    },
    {
      id: "remove-stamps",
      label: "Remove stamps…",
      disabled: stamps,
      onSelect: () => openDialog({ kind: "removeStamps", tabId }),
    },
  ];
}
