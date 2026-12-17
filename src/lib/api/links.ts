// SPDX-License-Identifier: GPL-3.0-or-later
// External links from documents. The engine only passes http, https and
// mailto URIs; this checks again before handing one to the system, and the
// UI asks the user first (DESIGN.md 2.7).
import { openUrl } from "@tauri-apps/plugin-opener";
import { asAppError } from "./index";

const ALLOWED = new Set(["http:", "https:", "mailto:"]);
// Control characters and bidirectional formatting characters can make the
// text a dialog shows differ from what opens, so such links are refused.
// eslint-disable-next-line no-control-regex
const DECEPTIVE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

export interface ExternalLink {
  /** The normalized URL: exactly what opens. IDN hosts are in punycode. */
  url: string;
  /** The host for web links, the address for mail links. */
  target: string;
  mail: boolean;
}

/** What a link would open, or null if Recto must not open it. */
export function externalLink(uri: string): ExternalLink | null {
  const raw = uri.trim();
  if (DECEPTIVE.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (!ALLOWED.has(url.protocol) || DECEPTIVE.test(url.href)) return null;
  const mail = url.protocol === "mailto:";
  if (!mail && !url.hostname) return null;
  return { url: url.href, target: mail ? mailAddress(url.pathname) : url.host, mail };
}

function mailAddress(path: string) {
  try {
    const decoded = decodeURIComponent(path);
    return DECEPTIVE.test(decoded) ? path : decoded;
  } catch {
    return path;
  }
}

/** The URL if Recto may open it, otherwise null. */
export function externalUrl(uri: string): string | null {
  return externalLink(uri)?.url ?? null;
}

/** A link as plain visible text: control and bidi characters made visible. */
export function visibleUri(uri: string): string {
  return uri.replace(new RegExp(DECEPTIVE.source, "g"), (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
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
