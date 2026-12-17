// SPDX-License-Identifier: GPL-3.0-or-later
// Small persistent key-value storage for settings and recent files. The store
// file is created by the Rust side (main.rs); the UI only opens it.
import { getStore, type Store } from "@tauri-apps/plugin-store";

const STORE_FILE = "recto.json";

let storePromise: Promise<Store | null> | undefined;

function store() {
  storePromise ??= getStore(STORE_FILE).catch((error: unknown) => {
    console.warn("Settings storage is unavailable", error);
    return null;
  });
  return storePromise;
}

export async function readValue<T>(key: string): Promise<T | undefined> {
  const handle = await store();
  return (await handle?.get<T>(key)) ?? undefined;
}

/** Writes a value; the store saves to disk shortly after (debounced in Rust). */
export async function writeValue(key: string, value: unknown) {
  const handle = await store();
  await handle?.set(key, value);
}
