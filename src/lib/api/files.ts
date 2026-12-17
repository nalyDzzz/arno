// SPDX-License-Identifier: GPL-3.0-or-later
import { exists } from "@tauri-apps/plugin-fs";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

/** Whether a PDF still exists at `path`. Unknown (permission, error) counts as yes. */
export async function pdfExists(path: string) {
  try {
    return await exists(path);
  } catch {
    return true;
  }
}

export function showInFolder(path: string) {
  return revealItemInDir(path);
}
