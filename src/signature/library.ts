// SPDX-License-Identifier: GPL-3.0-or-later
// Saved signatures and initials: transparent PNGs kept in Recto's settings
// store in app data, never sent anywhere. Placing one adds a Stamp.
import { create } from "zustand";
import type { DocId, Point } from "../lib/api/types";
import { addAnnotation, flattenOne, selectWhenListed } from "../annotate/actions";
import { signatureAnnotation, signatureRect } from "../annotate/build";
import type { PageSize } from "../annotate/gesture";
import { useAnnotate } from "../annotate/store";
import { dismissToast } from "../stores/toasts";

export type SignatureKind = "signature" | "initials";

export interface SavedSignature {
  id: string;
  kind: SignatureKind;
  /** data:image/png;base64,… */
  dataUrl: string;
  width: number;
  height: number;
  created: string;
  /** Made with "Keep for next time" off: used this session, never written to disk. */
  temporary?: boolean;
}

/** Signatures over this size are not kept (the engine takes up to 8 MB). */
const MAX_DATA_URL = 3_000_000;
export const MAX_SAVED = 12;

function isSaved(value: unknown): value is SavedSignature {
  const v = value as Partial<SavedSignature> | null;
  return (
    !!v &&
    typeof v.id === "string" &&
    (v.kind === "signature" || v.kind === "initials") &&
    typeof v.dataUrl === "string" &&
    v.dataUrl.startsWith("data:image/png;base64,") &&
    v.dataUrl.length <= MAX_DATA_URL &&
    typeof v.width === "number" &&
    v.width > 0 &&
    typeof v.height === "number" &&
    v.height > 0 &&
    typeof v.created === "string"
  );
}

export function sanitizeSignatures(saved: unknown): SavedSignature[] {
  return Array.isArray(saved) ? saved.filter(isSaved).slice(0, MAX_SAVED) : [];
}

export interface SignatureDialogState {
  /** Create a signature or initials, or manage the saved ones. */
  kind: SignatureKind | "manage";
  /** Where to place the new signature right after creating it (a page click). */
  place?: Placement;
  /** The tab whose Signature tool gets the new signature, to place by clicking. */
  tabId?: string;
}

interface SignaturesState {
  items: SavedSignature[];
  dialog: SignatureDialogState | null;
  hydrate(saved: unknown): void;
  add(signature: SavedSignature): void;
  remove(id: string): void;
  openDialog(kind: SignatureDialogState["kind"], place?: Placement, tabId?: string): void;
  closeDialog(): void;
}

export interface Placement {
  tabId: string;
  docId: DocId;
  page: number;
  at: Point;
  pageSize: PageSize;
}

export const useSignatures = create<SignaturesState>()((set) => ({
  items: [],
  dialog: null,
  hydrate: (saved) => set({ items: sanitizeSignatures(saved) }),
  add: (signature) =>
    set((state) => ({ items: [signature, ...state.items.filter((item) => item.id !== signature.id)].slice(0, MAX_SAVED) })),
  remove: (id) => set((state) => ({ items: state.items.filter((item) => item.id !== id) })),
  openDialog: (kind, place, tabId) => set({ dialog: { kind, place, tabId: tabId ?? place?.tabId } }),
  closeDialog: () => set({ dialog: null }),
}));

/** What goes to disk: everything but this session's temporary signatures. */
export function persistedSignatures(items: readonly SavedSignature[]) {
  return items.filter((item) => !item.temporary);
}

/**
 * A name for a saved signature that doesn't change as newer ones are added:
 * "Signature", or "Signature 2" for the second-oldest of its kind.
 */
export function signatureName(signature: SavedSignature, items: readonly SavedSignature[]) {
  const sameKind = items.filter((item) => item.kind === signature.kind);
  // Newest first in the library, so count from the end.
  const number = sameKind.length - sameKind.findIndex((item) => item.id === signature.id);
  const name = signature.kind === "initials" ? "Initials" : "Signature";
  return sameKind.length > 1 ? `${name} ${number}` : name;
}

export function dataUrlBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The signature the Signature tool places: the chosen one, else the newest. */
export function currentSignature(): SavedSignature | undefined {
  const items = useSignatures.getState().items;
  const chosen = useAnnotate.getState().signatureId;
  return items.find((item) => item.id === chosen) ?? items.find((item) => item.kind === "signature") ?? items[0];
}

/** The toast that says to click the page; placing a signature clears it. */
export const PLACE_HINT = "place-signature";

/**
 * Places a saved signature centered on a click, selects it so it can be
 * moved and resized, and flattens it into the page content when asked.
 */
export async function placeSignature(signature: SavedSignature, place: Placement, flatten = false) {
  dismissToast(PLACE_HINT);
  const width = signature.kind === "initials" ? 72 : 160;
  const rect = signatureRect(place.at, signature.width / signature.height, place.pageSize, width);
  const label = signature.kind === "initials" ? "Initials" : "Signature";
  const result = await addAnnotation(
    place.docId,
    place.page,
    signatureAnnotation(rect, dataUrlBytes(signature.dataUrl), label),
  );
  useAnnotate.getState().setTool(place.tabId, "select");
  if (result?.annotationId) {
    const ref = { docId: place.docId, page: place.page, id: result.annotationId };
    if (flatten) await flattenOne(place.docId, place.page, result.annotationId, place.tabId);
    else await selectWhenListed(place.tabId, ref);
  }
  return result;
}
