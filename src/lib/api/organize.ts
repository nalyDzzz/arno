// SPDX-License-Identifier: GPL-3.0-or-later
// File choosers for Organize jobs (Windows dialogs) and the one temporary
// file the UI names: images inserted into a document are made into a PDF in
// the temp folder first, then inserted, then removed. Choosing only returns
// paths; reading and writing files is the engine's job.
import { open } from "@tauri-apps/plugin-dialog";
import { remove } from "@tauri-apps/plugin-fs";
import { tempDir } from "@tauri-apps/api/path";
import { asAppError } from "./index";

export const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "bmp", "gif", "webp"];

async function choose(options: Parameters<typeof open>[0]) {
  try {
    return await open(options);
  } catch (error) {
    throw asAppError(error);
  }
}

function list(picked: string | string[] | null) {
  if (!picked) return [];
  return Array.isArray(picked) ? picked : [picked];
}

/** PDFs to merge or insert; empty when the user cancelled. */
export async function choosePdfs(multiple = true): Promise<string[]> {
  return list(await choose({ multiple, filters: [{ name: "PDF", extensions: ["pdf"] }] }));
}

/** Pictures for Images to PDF and Insert images; empty when cancelled. */
export async function chooseImages(): Promise<string[]> {
  return list(
    await choose({ multiple: true, filters: [{ name: "Images", extensions: IMAGE_EXTENSIONS }] }),
  );
}

/** A folder for split parts or exported images; null when cancelled. */
export async function chooseFolder(defaultPath?: string): Promise<string | null> {
  const picked = await choose({ directory: true, multiple: false, defaultPath });
  return typeof picked === "string" && picked ? picked : null;
}

/** An unused path in the temp folder for images on their way into a document. */
export async function insertTempPath(): Promise<string> {
  try {
    const folder = await tempDir();
    const separator = folder.endsWith("\\") || folder.endsWith("/") ? "" : "\\";
    return `${folder}${separator}recto-insert-${crypto.randomUUID()}.pdf`;
  } catch (error) {
    throw asAppError(error);
  }
}

/** Removes a file made by insertTempPath (the capability allows only those). */
export async function removeInsertTemp(path: string): Promise<void> {
  try {
    await remove(path);
  } catch {
    // A leftover in the temp folder is harmless; Windows cleans it up.
  }
}
