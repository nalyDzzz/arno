// SPDX-License-Identifier: GPL-3.0-or-later
// The Windows Save dialog for Save as. Choosing a file only returns a path;
// writing it is the engine's job.
import { save } from "@tauri-apps/plugin-dialog";
import { asAppError } from "./index";

/** The chosen PDF path, or null when the user cancelled. */
export async function chooseSavePath(defaultPath?: string): Promise<string | null> {
  try {
    const path = await save({
      defaultPath,
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!path) return null;
    // The dialog keeps whatever the user typed; a PDF always ends in .pdf.
    return /\.pdf$/i.test(path) ? path : `${path}.pdf`;
  } catch (error) {
    throw asAppError(error);
  }
}
