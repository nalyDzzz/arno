// SPDX-License-Identifier: GPL-3.0-or-later
// Saved signatures and initials: transparent PNGs kept in Recto's settings
// store in app data, never sent anywhere. Placing one adds a Stamp.
import { create } from "zustand";
import type { DocId, Point } from "../lib/api/types";
import { addAnnotation, flattenOne } from "../annotate/actions";
import { signatureAnnotation, signatureRect } from "../annotate/build";
import type { PageSize } from "../annotate/gesture";
import { useAnnotate } from "../annotate/store";

export type SignatureKind = "signature" | "initials";

export interface SavedSignature {
  id: string;
  kind: SignatureKind;
  /** data:image/png;base64,… */
  dataUrl: string;
  width: number;
  height: number;
  created: string;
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

interface SignaturesState {
  items: SavedSignature[];
  /** After the create dialog: where to place the new signature. */
  dialog: { kind: SignatureKind; place?: Placement } | null;
  hydrate(saved: unknown): void;
  add(signature: SavedSignature): void;
  remove(id: string): void;
  openDialog(kind: SignatureKind, place?: Placement): void;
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
  openDialog: (kind, place) => set({ dialog: { kind, place } }),
  closeDialog: () => set({ dialog: null }),
}));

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

/**
 * Places a saved signature centered on a click, selects it so it can be
 * moved and resized, and flattens it into the page content when asked.
 */
export async function placeSignature(signature: SavedSignature, place: Placement, flatten = false) {
  const width = signature.kind === "initials" ? 72 : 160;
  const rect = signatureRect(place.at, signature.width / signature.height, place.pageSize, width);
  const result = await addAnnotation(place.docId, place.page, signatureAnnotation(rect, dataUrlBytes(signature.dataUrl)), {
    tabId: place.tabId,
  });
  useAnnotate.getState().setTool(place.tabId, "select");
  if (result?.annotationId) {
    if (flatten) await flattenOne(place.docId, place.page, result.annotationId, place.tabId);
    else useAnnotate.getState().select(place.tabId, { page: place.page, id: result.annotationId });
  }
  return result;
}
