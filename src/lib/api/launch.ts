// SPDX-License-Identifier: GPL-3.0-or-later
// PDFs given at startup (file association, "Open with", command line) and PDFs
// forwarded by a second launch to this window (single instance).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** True for errors that mean the command is not registered (older core). */
function isMissingCommand(error: unknown) {
  if (typeof error === "string") return /not found|unknown command|not allowed/i.test(error);
  return false;
}

/** PDF paths given at startup. Returns them once, then []. */
export async function takeLaunchPaths(): Promise<string[]> {
  try {
    const paths = await invoke<string[]>("takeLaunchPaths");
    return Array.isArray(paths) ? paths : [];
  } catch (error) {
    if (isMissingCommand(error)) return [];
    throw error;
  }
}

/** Calls `handler` with the PDF paths a second launch forwarded. */
export function onOpenPaths(handler: (paths: string[]) => void) {
  return listen<{ paths: string[] }>("open-paths", (event) => {
    if (Array.isArray(event.payload?.paths)) handler(event.payload.paths);
  });
}
