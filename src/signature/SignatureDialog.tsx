// SPDX-License-Identifier: GPL-3.0-or-later
// Create a signature or initials (Draw, Type or Image) as a transparent PNG,
// keep it in Recto's settings on this computer, and place it; or manage the
// saved ones. Drawing is smoothed; a photo's paper is made transparent.
import { Trash2, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { steady } from "../annotate/geometry";
import { useAnnotate } from "../annotate/store";
import { INK_COLORS, colorToHex, hexToColor, type Swatch } from "../annotate/tools";
import { Swatches } from "../annotate/Swatches";
import { Button, Field, IconButton, Segmented, cx } from "../components/controls";
import { Dialog } from "../components/Dialog";
import { showToast } from "../stores/toasts";
import { useViews } from "../stores/views";
import {
  PLACE_HINT,
  placeSignature,
  signatureName,
  useSignatures,
  type SavedSignature,
  type SignatureDialogState,
  type SignatureKind,
} from "./library";
import {
  drawStrokes,
  fontShorthand,
  photoImage,
  scriptFonts,
  strokesImage,
  textImage,
  type ScriptFont,
  type SignatureImage,
  type Stroke,
} from "./render";
import styles from "./Signature.module.css";

type Method = "draw" | "type" | "image";

/** Signature ink: black and blue, as on paper. */
const SIGNATURE_INKS: readonly Swatch[] = [INK_COLORS[0]!, INK_COLORS[2]!];

/** Pen width on the pad, in CSS pixels. */
const PEN = 2.6;
const MAX_FILE = 20 * 1024 * 1024;

export function SignatureDialogHost() {
  const dialog = useSignatures((state) => state.dialog);
  const close = useSignatures((state) => state.closeDialog);
  if (!dialog) return null;
  if (dialog.kind === "manage") return <ManageDialog onClose={close} />;
  return <CreateDialog key={dialog.kind} dialog={dialog as SignatureDialogState & { kind: SignatureKind }} onClose={close} />;
}

function CreateDialog({ dialog, onClose }: { dialog: SignatureDialogState & { kind: SignatureKind }; onClose: () => void }) {
  const initials = dialog.kind === "initials";
  const [method, setMethod] = useState<Method>("draw");
  const [ink, setInk] = useState(SIGNATURE_INKS[0]!.hex);
  const [keep, setKeep] = useState(true);
  const [image, setImage] = useState<SignatureImage | null>(null);
  const [busy, setBusy] = useState(false);
  const noun = initials ? "initials" : "signature";

  const create = async () => {
    if (!image || busy) return;
    setBusy(true);
    const signature: SavedSignature = {
      id: `sig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      kind: dialog.kind,
      dataUrl: image.dataUrl,
      width: image.width,
      height: image.height,
      created: new Date().toISOString(),
      temporary: keep ? undefined : true,
    };
    useSignatures.getState().add(signature);
    useAnnotate.getState().setSignature(signature.id);
    onClose();
    if (dialog.place) {
      await placeSignature(signature, dialog.place);
    } else if (dialog.tabId) {
      useViews.getState().patch(dialog.tabId, { mode: "annotate" });
      useAnnotate.getState().setTool(dialog.tabId, "signature");
      showToast({
        kind: "info",
        key: PLACE_HINT,
        text: `Click the page where your ${initials ? "initials go" : "signature goes"}.`,
      });
    }
  };

  return (
    <Dialog
      title={initials ? "Create initials" : "Create signature"}
      wide
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!image || busy} onClick={() => void create()}>
            {dialog.place ? `Place ${noun}` : `Create ${noun}`}
          </Button>
        </>
      }
    >
      <div className={styles.methods}>
        <Segmented<Method>
          label="How to make it"
          value={method}
          onChange={(next) => {
            setMethod(next);
            setImage(null);
          }}
          items={[
            { value: "draw", label: "Draw" },
            { value: "type", label: "Type" },
            { value: "image", label: "Image" },
          ]}
        />
        {method !== "image" && (
          <Swatches label="Ink color" palette={SIGNATURE_INKS} value={hexToColor(ink)} onChange={(color) => setInk(colorToHex(color))} small />
        )}
      </div>
      {method === "draw" && <DrawPad ink={ink} initials={initials} onChange={setImage} />}
      {method === "type" && <TypePad ink={ink} initials={initials} onChange={setImage} />}
      {method === "image" && <ImagePad onChange={setImage} />}
      <label className={styles.keep}>
        <input type="checkbox" checked={keep} onChange={(event) => setKeep(event.target.checked)} />
        Keep for next time
      </label>
      <p className={styles.privacy}>
        Saved {initials ? "initials" : "signatures"} stay on this computer, in Recto's settings. Placing one adds an
        image to the page; it isn't a certificate-based digital signature.
      </p>
    </Dialog>
  );
}

function DrawPad({ ink, initials, onChange }: { ink: string; initials: boolean; onChange: (image: SignatureImage | null) => void }) {
  const pad = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<Stroke[]>([]);
  const drawing = useRef<{ id: number; last: { x: number; y: number } } | null>(null);
  const [empty, setEmpty] = useState(true);

  const scale = () => window.devicePixelRatio || 1;
  const redraw = () => {
    const canvas = pad.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    // The pad is light in both themes: what you see is what the page gets.
    drawStrokes(context, strokes.current, ink, PEN * scale());
  };

  // Size the canvas to its box in device pixels, then draw what's there.
  useEffect(() => {
    const canvas = pad.current;
    if (!canvas) return;
    // Layout size, not the box: the dialog may still be scaling in.
    canvas.width = Math.round(canvas.offsetWidth * scale());
    canvas.height = Math.round(canvas.offsetHeight * scale());
  }, []);

  // New ink color: redraw and re-export.
  useEffect(() => {
    redraw();
    const canvas = pad.current;
    if (canvas && strokes.current.length > 0) {
      onChange(strokesImage(strokes.current, canvas.width, canvas.height, ink, PEN * scale()));
    }
    // Only when the color changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ink]);

  /** A client point in canvas pixels, whatever the pad's current transform. */
  const toCanvas = (canvas: HTMLCanvasElement, clientX: number, clientY: number) => {
    const box = canvas.getBoundingClientRect();
    return {
      x: ((clientX - box.left) * canvas.width) / box.width,
      y: ((clientY - box.top) * canvas.height) / box.height,
    };
  };

  const finish = () => {
    drawing.current = null;
    const canvas = pad.current;
    if (!canvas) return;
    onChange(strokesImage(strokes.current, canvas.width, canvas.height, ink, PEN * scale()));
  };

  return (
    <div className={styles.padWrap}>
      <canvas
        ref={pad}
        className={cx(styles.pad, initials && styles.small)}
        aria-label={initials ? "Draw your initials here with the mouse, pen or a finger" : "Draw your signature here with the mouse, pen or a finger"}
        role="img"
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          const p = toCanvas(event.currentTarget, event.clientX, event.clientY);
          strokes.current.push([p]);
          drawing.current = { id: event.pointerId, last: p };
          setEmpty(false);
          redraw();
        }}
        onPointerMove={(event) => {
          const active = drawing.current;
          if (!active || active.id !== event.pointerId) return;
          // Coalesced events give the pen's full path between frames.
          const samples = event.nativeEvent.getCoalescedEvents?.() ?? [event.nativeEvent];
          const stroke = strokes.current[strokes.current.length - 1]!;
          for (const sample of samples) {
            const raw = toCanvas(event.currentTarget, sample.clientX, sample.clientY);
            active.last = steady(active.last, raw, 0.5);
            stroke.push(active.last);
          }
          redraw();
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
      />
      <div className={styles.baseline} aria-hidden="true">
        <span>×</span>
      </div>
      {empty && <span className={styles.placeholder}>{initials ? "Draw your initials" : "Sign here"}</span>}
      <Button
        variant="subtle"
        className={styles.clear}
        disabled={empty}
        onClick={() => {
          strokes.current = [];
          setEmpty(true);
          redraw();
          onChange(null);
        }}
      >
        Clear
      </Button>
    </div>
  );
}

function TypePad({ ink, initials, onChange }: { ink: string; initials: boolean; onChange: (image: SignatureImage | null) => void }) {
  const fonts = useMemo(() => scriptFonts(), []);
  const [text, setText] = useState("");
  const [font, setFont] = useState<ScriptFont>(fonts[0]!);

  useEffect(() => {
    onChange(text.trim() ? textImage(text, font, ink) : null);
  }, [text, font, ink, onChange]);

  return (
    <div className={styles.type}>
      <Field>
        <input
          value={text}
          maxLength={initials ? 6 : 60}
          placeholder={initials ? "Your initials" : "Your name"}
          aria-label={initials ? "Your initials" : "Your name"}
          onChange={(event) => setText(event.target.value)}
        />
      </Field>
      <div className={styles.fonts} role="radiogroup" aria-label="Handwriting style">
        {fonts.map((item) => {
          const checked = item.label === font.label;
          return (
            <button
              key={item.label}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={item.label}
              tabIndex={checked ? 0 : -1}
              className={cx(styles.font, checked && styles.fontChecked)}
              style={{ font: fontShorthand(item, initials ? 30 : 28), color: ink }}
              onClick={() => setFont(item)}
              onKeyDown={(event) => {
                const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
                if (!step) return;
                event.preventDefault();
                const index = fonts.findIndex((candidate) => candidate.label === font.label);
                const next = fonts[(index + step + fonts.length) % fonts.length]!;
                setFont(next);
                (event.currentTarget.parentElement?.querySelector(`[aria-label="${next.label}"]`) as HTMLElement | null)?.focus();
              }}
            >
              {text.trim() || (initials ? "A.R." : "Your name")}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ImagePad({ onChange }: { onChange: (image: SignatureImage | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [bitmap, setBitmap] = useState<{ name: string; image: ImageBitmap } | null>(null);
  const [strength, setStrength] = useState(40);
  const [problem, setProblem] = useState<string | null>(null);
  const preview = useMemo(() => (bitmap ? photoImage(bitmap.image, strength) : null), [bitmap, strength]);

  useEffect(() => {
    if (bitmap) onChange(preview);
  }, [bitmap, preview, onChange]);

  useEffect(() => () => bitmap?.image.close(), [bitmap]);

  const choose = async (file: File | undefined) => {
    if (!file) return;
    setProblem(null);
    if (!/^image\/(png|jpeg)$/.test(file.type)) {
      setProblem("Choose a PNG or JPEG image.");
      return;
    }
    if (file.size > MAX_FILE) {
      setProblem("That image is over 20 MB. Choose a smaller photo or scan.");
      return;
    }
    try {
      setBitmap({ name: file.name, image: await createImageBitmap(file) });
    } catch {
      setProblem("Recto couldn't read that image.");
    }
  };

  const warn =
    preview && strength > 0 && (preview.coverage ?? 0) > 0.6
      ? "Much of the background is still there. Move the slider right to remove more."
      : null;

  return (
    <div className={styles.image}>
      <div className={styles.imageRow}>
        <Button icon={Upload} onClick={() => input.current?.click()}>
          {bitmap ? "Choose another image…" : "Choose image…"}
        </Button>
        <span className={styles.fileName}>{bitmap?.name ?? "A photo or scan of your signature on light paper"}</span>
        <input
          ref={input}
          type="file"
          accept="image/png,image/jpeg"
          hidden
          onChange={(event) => {
            void choose(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>
      <div className={styles.preview}>
        {preview ? (
          <img
            src={preview.dataUrl}
            alt={strength === 0 ? "Your image" : "Your image, with the background removed"}
          />
        ) : (
          <span>No image yet</span>
        )}
      </div>
      <label className={styles.slider}>
        <span>Remove background</span>
        <input
          type="range"
          min={0}
          max={100}
          value={strength}
          disabled={!bitmap}
          onChange={(event) => setStrength(Number(event.target.value))}
          aria-valuetext={strength === 0 ? "Off" : `${strength}%`}
        />
        <span className={styles.sliderValue}>{strength === 0 ? "Off" : `${strength}%`}</span>
      </label>
      {(problem || warn) && <p className={styles.problem}>{problem ?? warn}</p>}
    </div>
  );
}

function ManageDialog({ onClose }: { onClose: () => void }) {
  const items = useSignatures((state) => state.items);
  const current = useAnnotate((state) => state.signatureId);
  const list = useRef<HTMLUListElement>(null);
  const remove = (item: SavedSignature, index: number) => {
    useSignatures.getState().remove(item.id);
    if (item.id === current) useAnnotate.getState().setSignature(null);
    // Focus stays in the list: the next Delete, else the previous, else Close.
    requestAnimationFrame(() => {
      const buttons = list.current?.querySelectorAll<HTMLElement>("button");
      const next = buttons?.[Math.min(index, buttons.length - 1)];
      if (next) next.focus();
      else [...document.querySelectorAll<HTMLElement>("[role=dialog] button")].at(-1)?.focus();
    });
  };
  return (
    <Dialog title="Saved signatures" wide onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      {items.length === 0 ? (
        <p className={styles.privacy}>No saved signatures. Create one from the Signature tool in Annotate.</p>
      ) : (
        <ul ref={list} className={styles.saved}>
          {items.map((item, index) => (
            <li key={item.id} className={styles.savedItem}>
              <span className={styles.savedPreview}>
                <img src={item.dataUrl} alt="" />
              </span>
              <span className={styles.savedText}>
                <span>
                  {signatureName(item, items)}
                  {item.id === current ? " (in use)" : ""}
                </span>
                <span className={styles.savedMeta}>
                  {item.temporary ? "This session only" : `Saved ${new Date(item.created).toLocaleDateString()}`}
                </span>
              </span>
              <IconButton
                icon={Trash2}
                label={`Delete ${signatureName(item, items).toLowerCase()}`}
                tip="Delete"
                tipAlign="end"
                onClick={() => remove(item, index)}
              />
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
