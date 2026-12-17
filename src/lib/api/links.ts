// SPDX-License-Identifier: GPL-3.0-or-later
// External links from documents. The engine only passes http, https and
// mailto URIs; this checks again before handing one to the system, and the
// UI asks the user first (DESIGN.md 2.7).
import { openUrl } from "@tauri-apps/plugin-opener";
import { asAppError } from "./index";

const ALLOWED = new Set(["http:", "https:", "mailto:"]);

/** The URL if Recto may open it, otherwise null. */
export function externalUrl(uri: string): string | null {
  try {
    const url = new URL(uri.trim());
    return ALLOWED.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** Opens a confirmed link in the default browser or mail app. */
export async function openExternal(uri: string): Promise<void> {
  const url = externalUrl(uri);
  if (!url) throw { code: "unsupported", message: "Recto opens only web and email links." };
  try {
    await openUrl(url);
  } catch (error) {
    throw asAppError(error);
  }
}
