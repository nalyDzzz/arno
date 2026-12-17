// SPDX-License-Identifier: GPL-3.0-or-later
// Window chrome: caption buttons, maximize state, focus, theme, full screen,
// file drops, and the Snap Layouts overlay that tauri-plugin-frame places
// over the maximize button.
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";

const appWindow = () => getCurrentWindow();

export const minimizeWindow = () => appWindow().minimize();
export const toggleMaximizeWindow = () => appWindow().toggleMaximize();
export const closeWindow = () => appWindow().close();
export const isWindowMaximized = () => appWindow().isMaximized();
export const isWindowFullscreen = () => appWindow().isFullscreen();
export const setWindowFullscreen = (on: boolean) => appWindow().setFullscreen(on);
export const setWindowTitle = (title: string) => appWindow().setTitle(title);

/** Light or dark caption and Mica tint; null follows the system. */
export const setWindowTheme = (theme: "light" | "dark" | null) => appWindow().setTheme(theme);

export function onWindowResized(handler: () => void) {
  return appWindow().onResized(handler);
}

export function onWindowFocusChanged(handler: (focused: boolean) => void) {
  return appWindow().onFocusChanged((event) => handler(event.payload));
}

export type MaximizeButtonEvent = "enter" | "leave" | "down" | "up" | "click";

/**
 * Pointer events from the native overlay over the maximize button. The web
 * page gets no mouse events there, so hover and press states come from here.
 */
export async function onMaximizeButton(handler: (event: MaximizeButtonEvent) => void) {
  const names: [string, MaximizeButtonEvent][] = [
    ["tauri-frame://snap/mouseenter", "enter"],
    ["tauri-frame://snap/mouseleave", "leave"],
    ["tauri-frame://snap/mousedown", "down"],
    ["tauri-frame://snap/mouseup", "up"],
    ["tauri-frame://snap/click", "click"],
  ];
  const unlisten = await Promise.all(
    names.map(([name, kind]) => listen(name, () => handler(kind))),
  );
  return () => unlisten.forEach((stop) => stop());
}

export type FileDrop =
  | { type: "enter"; paths: string[] }
  | { type: "drop"; paths: string[] }
  | { type: "leave" };

export function onFileDrop(handler: (event: FileDrop) => void): Promise<UnlistenFn> {
  return getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type === "enter" || payload.type === "drop") {
      handler({ type: payload.type, paths: payload.paths });
    } else if (payload.type === "leave") {
      handler({ type: "leave" });
    }
  });
}
