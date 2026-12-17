// SPDX-License-Identifier: GPL-3.0-or-later
// PDF dates ("D:20261217143000+01'00'") for comment lists and popovers.

/** The date in a PDF date string, or null if it can't be read. */
export function parsePdfDate(value: string): Date | null {
  const match = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Zz+-])?(\d{2})?'?(\d{2})?'?/.exec(value.trim());
  if (!match) return null;
  const [, year, month = "01", day = "01", hour = "00", minute = "00", second = "00", zone, zoneHours, zoneMinutes] =
    match;
  const utc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  if (Number.isNaN(utc)) return null;
  let offset = 0;
  if (zone === "+" || zone === "-") {
    offset = (Number(zoneHours ?? 0) * 60 + Number(zoneMinutes ?? 0)) * (zone === "+" ? 1 : -1);
  } else if (!zone) {
    // No zone: local time, as most writers mean it.
    return new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  }
  return new Date(utc - offset * 60_000);
}

/** "17 Dec 2026, 14:30", or the raw text when it isn't a PDF date. */
export function formatPdfDate(value: string, locale?: string): string {
  if (!value) return "";
  const date = parsePdfDate(value);
  if (!date) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

/**
 * A short date for narrow lists: the time today, "17 Dec" this year, the
 * full date otherwise. Empty when the value isn't a PDF date.
 */
export function shortPdfDate(value: string, now = new Date(), locale?: string): string {
  const date = value ? parsePdfDate(value) : null;
  if (!date) return "";
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(date);
  }
  if (date.getFullYear() === now.getFullYear()) {
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
  }
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}
