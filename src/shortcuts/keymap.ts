// SPDX-License-Identifier: GPL-3.0-or-later
// Central keyboard-shortcut registry: parses "Ctrl+Shift+Tab" style chords,
// normalizes keyboard events and resolves them to commands.

export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/**
 * Where a binding applies.
 * - `global`: everywhere, including text fields (Ctrl combinations).
 * - `view`: not while typing in a text field.
 * - `canvas`: only when focus is on the document or nowhere in particular,
 *   so arrow keys keep working inside lists, tabs and menus.
 */
export type Scope = "global" | "view" | "canvas";

export interface Binding<C extends string = string> {
  command: C;
  keys: readonly string[];
  scope?: Scope;
  /** Label for the shortcuts sheet. */
  label?: string;
}

export interface FocusContext {
  inTextField: boolean;
  /** Focus is inside a composite widget that uses arrow keys itself. */
  inWidget: boolean;
}

const NAMED: Record<string, string> = {
  plus: "plus",
  "+": "plus",
  "=": "plus",
  minus: "minus",
  "-": "minus",
  pgup: "pageup",
  pageup: "pageup",
  pgdn: "pagedown",
  pagedown: "pagedown",
  up: "arrowup",
  down: "arrowdown",
  left: "arrowleft",
  right: "arrowright",
  esc: "escape",
  escape: "escape",
  space: "space",
  del: "delete",
  delete: "delete",
  enter: "enter",
  tab: "tab",
  home: "home",
  end: "end",
  "\\": "\\",
  "/": "/",
  ",": ",",
};

export function chordId(chord: { ctrl: boolean; shift: boolean; alt: boolean; key: string }) {
  return `${chord.ctrl ? "c" : ""}${chord.shift ? "s" : ""}${chord.alt ? "a" : ""}:${chord.key}`;
}

/** Parses "Ctrl+Shift+Plus" into a chord id; throws on typos so tests catch them. */
export function parseChord(text: string) {
  const parts = text.split("+");
  // "Ctrl++" style is not used; Plus is spelled out.
  const keyName = parts.pop()!.trim().toLowerCase();
  const chord = { ctrl: false, shift: false, alt: false, key: "" };
  for (const part of parts) {
    const modifier = part.trim().toLowerCase();
    if (modifier === "ctrl") chord.ctrl = true;
    else if (modifier === "shift") chord.shift = true;
    else if (modifier === "alt") chord.alt = true;
    else throw new Error(`Unknown modifier "${part}" in "${text}"`);
  }
  if (NAMED[keyName]) chord.key = NAMED[keyName];
  else if (/^f([1-9]|1[0-2])$/.test(keyName)) chord.key = keyName;
  else if (/^[a-z0-9]$/.test(keyName)) chord.key = keyName;
  else throw new Error(`Unknown key "${keyName}" in "${text}"`);
  return chordId(chord);
}

/**
 * Normalized key of an event. Digits and punctuation use the physical key so
 * Shift does not change them (Ctrl+Shift+= is Ctrl+Shift+Plus); letters use
 * the layout's character, as browsers do.
 */
export function eventKey(event: Pick<KeyLike, "key" | "code">): string {
  const { key, code } = event;
  if (code === "Equal" || code === "NumpadAdd" || key === "+") return "plus";
  if (code === "Minus" || code === "NumpadSubtract" || key === "-") return "minus";
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code);
  if (digit) return digit[1]!;
  if (code === "Backslash" || code === "IntlBackslash") return "\\";
  if (code === "Slash" || code === "NumpadDivide") return "/";
  if (code === "Comma") return ",";
  if (key === " " || code === "Space") return "space";
  if (key.length === 1) {
    const lower = key.toLowerCase();
    if (/^[a-z]$/.test(lower)) return lower;
    const letter = /^Key([A-Z])$/.exec(code);
    if (letter) return letter[1]!.toLowerCase();
    return lower;
  }
  return key.toLowerCase();
}

export function eventChord(event: KeyLike) {
  return chordId({
    ctrl: event.ctrlKey || event.metaKey,
    shift: event.shiftKey,
    alt: event.altKey,
    key: eventKey(event),
  });
}

export interface Keymap<C extends string> {
  resolve(event: KeyLike, context: FocusContext): C | null;
  bindings: readonly Binding<C>[];
}

export function createKeymap<C extends string>(bindings: readonly Binding<C>[]): Keymap<C> {
  const table = new Map<string, Binding<C>>();
  for (const binding of bindings) {
    for (const keys of binding.keys) {
      const id = parseChord(keys);
      const existing = table.get(id);
      if (existing) {
        throw new Error(`${keys} is bound to both ${existing.command} and ${binding.command}`);
      }
      table.set(id, binding);
    }
  }
  return {
    bindings,
    resolve(event, context) {
      const binding = table.get(eventChord(event));
      if (!binding) return null;
      const scope = binding.scope ?? "global";
      if (scope !== "global" && context.inTextField) return null;
      if (scope === "canvas" && context.inWidget) return null;
      return binding.command;
    },
  };
}

/** Windows notation for tooltips and the shortcuts sheet: "Ctrl+Shift+S". */
export function formatKeys(keys: string) {
  return keys
    .split("+")
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "pgup") return "PgUp";
      if (lower === "pgdn") return "PgDn";
      if (lower === "esc") return "Esc";
      return part.length === 1 ? part.toUpperCase() : part;
    })
    .join("+");
}
