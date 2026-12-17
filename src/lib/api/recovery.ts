// SPDX-License-Identifier: GPL-3.0-or-later
// Recovery copies (ARCHITECTURE "Object editing"): the engine writes them to
// the app data folder and lists them; the UI opens or saves them. The UI has
// no file system access to delete one: the dialog plugin widens the fs scope
// with every path the user picks, so a remove permission would reach those
// files too. Only deleteRecoveryFile can discard a recovery copy.

const PREFIX = "Recto-recovery-";

/** The file name part of a recovery copy's path. */
export function recoveryFileName(path: string) {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

export function isRecoveryPath(path: string) {
  const name = recoveryFileName(path);
  return name.startsWith(PREFIX) && /\.pdf$/i.test(name);
}

/**
 * The original's name, as the engine wrote it into the copy's name
 * ("Recto-recovery-<name>-<16 random characters>.pdf", name cut at 60).
 */
export function recoveredStem(path: string) {
  return recoveryFileName(path)
    .slice(PREFIX.length)
    .replace(/-[A-Za-z0-9]{16}\.pdf$/i, "")
    .replace(/\.pdf$/i, "");
}
