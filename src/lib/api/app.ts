// SPDX-License-Identifier: GPL-3.0-or-later
// App metadata for the About dialog.
import { getVersion } from "@tauri-apps/api/app";

export async function appVersion(): Promise<string> {
  try {
    return await getVersion();
  } catch {
    return "";
  }
}
