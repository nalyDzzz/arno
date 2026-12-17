// SPDX-License-Identifier: GPL-3.0-or-later
// Display text for document properties and open errors.
import type { AppError } from "../lib/api/types";

/** "2.4 MB", using 1024-based units as Windows Explorer does. */
export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = value < 10 ? 1 : 0;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/**
 * Parses a PDF date ("D:20261217094100+01'00'") into a Date. Returns null
 * for anything that is not one, so the raw text can be shown instead.
 */
export function parsePdfDate(text: string): Date | null {
  const match =
    /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([Zz+-])(?:(\d{2})'?(\d{2})?'?)?)?$/.exec(
      text.trim(),
    );
  if (!match) return null;
  const [, y, mo = "01", d = "01", h = "00", mi = "00", s = "00", sign, oh = "00", om = "00"] = match;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number.isNaN(utc)) return null;
  if (!sign) {
    // No zone: local time, as most writers mean it.
    return new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  }
  const offset = (Number(oh) * 60 + Number(om)) * 60_000;
  if (sign === "+") return new Date(utc - offset);
  if (sign === "-") return new Date(utc + offset);
  return new Date(utc);
}

export function formatPdfDate(text: string | undefined, locale?: string) {
  if (!text) return "";
  const date = parsePdfDate(text);
  if (!date) return text;
  return date.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

/** One line explaining an open failure, by error code. */
export function openErrorReason(error: AppError | undefined): string {
  switch (error?.code) {
    case "invalidPdf":
      return "The file is damaged or isn't a PDF.";
    case "fileNotFound":
      return "The file was moved, renamed or deleted.";
    case "io":
      return "The file couldn't be read. It may be open in another app or on a drive that isn't available.";
    case "unsupported":
      return "This PDF uses a feature Recto doesn't support yet.";
    case "engineUnavailable":
      return "Recto's PDF engine stopped. Restart Recto, then open the file again.";
    default:
      return "Something went wrong while opening it.";
  }
}
