// SPDX-License-Identifier: GPL-3.0-or-later
// Dialogs of Organize mode: the signed-document question, a password for an
// inserted file, Insert pages from file, Insert images, Split, Merge, Images
// to PDF, Export as images, the stamps (watermark, header or footer, page
// numbers) with a live preview, and Remove stamps.
import { ArrowDown, ArrowUp, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type Ref,
} from "react";
import { Button, IconButton } from "../components/controls";
import { Dialog } from "../components/Dialog";
import { renderPage } from "../lib/api";
import { chooseFolder, chooseImages, choosePdfs } from "../lib/api/organize";
import type { DocumentInfo, StampPosition } from "../lib/api/types";
import { documentTitle, fileName, folderOf } from "../lib/paths";
import { pageRevision } from "../stores/edits";
import { useViews } from "../stores/views";
import { generationFor } from "../viewer/engine";
import { useDevicePixelRatio } from "../viewer/useDevicePixelRatio";
import { insertionTarget, organizeEdit, selectedPages } from "./actions";
import {
  besideDocument,
  chooseOutput,
  exportImages,
  imagesToPdf,
  insertFromFile,
  insertImages,
  mergeFiles,
  splitDocument,
  type ImageLayout,
} from "./jobs";
import { formatPageList, parsePageList, parseRanges, patternError } from "./jobState";
import {
  BASELINE_OFFSET,
  NUMBER_FORMATS,
  STAMP_DEFAULTS,
  STAMP_TITLES,
  stampCenter,
  stampError,
  stampText,
  type StampKind,
  type StampSpec,
} from "./stamps";
import { docTab, useOrganize, type OrganizeDialog } from "./store";
import controls from "../components/controls.module.css";
import styles from "./OrganizeDialogs.module.css";

type Of<K extends OrganizeDialog["kind"]> = Extract<OrganizeDialog, { kind: K }>;

function close() {
  useOrganize.getState().closeDialog();
}

function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.label}>{label}</span>
      <div className={styles.control}>
        {children}
        {hint && <p className={styles.hint}>{hint}</p>}
      </div>
    </div>
  );
}

function Select<V extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: V;
  options: readonly (readonly [V, string])[];
  onChange: (value: V) => void;
  disabled?: boolean;
}) {
  return (
    <select
      className={styles.select}
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value as V)}
    >
      {options.map(([option, text]) => (
        <option key={option} value={option}>
          {text}
        </option>
      ))}
    </select>
  );
}

function TextInput({
  label,
  value,
  onChange,
  invalid,
  type = "text",
  min,
  max,
  width,
  disabled,
  inputRef,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  invalid?: boolean;
  type?: "text" | "number";
  min?: number;
  max?: number;
  width?: string;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  return (
    <label className={controls.field} data-invalid={invalid || undefined} style={width ? { width } : undefined}>
      <input
        ref={inputRef}
        type={type}
        value={value}
        min={min}
        max={max}
        aria-label={label}
        aria-invalid={invalid || undefined}
        spellCheck={false}
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

function Footer({ action, onAction, disabled }: { action: string; onAction: () => void; disabled?: boolean }) {
  return (
    <>
      <Button onClick={close}>Cancel</Button>
      <Button variant="primary" disabled={disabled} onClick={onAction}>
        {action}
      </Button>
    </>
  );
}

// ------------------------------------------------------------ page choice

type PagesChoice = "all" | "selected" | "custom";

function usePages(tabId: string, doc: DocumentInfo, initial: PagesChoice = "all") {
  const selected = useMemo(() => selectedPages(tabId), [tabId]);
  const [choice, setChoice] = useState<PagesChoice>(selected.length ? initial : "all");
  const [text, setText] = useState(() => formatPageList(selected.length ? selected : [0]));
  const parsed = choice === "custom" ? parsePageList(text, doc.pageCount) : null;
  const pages: number[] | undefined =
    choice === "selected" ? selected : parsed && "pages" in parsed ? parsed.pages : undefined;
  const error = parsed && "error" in parsed ? parsed.error : null;
  const field = (
    <div className={styles.stack}>
      <Select<PagesChoice>
        label="Pages"
        value={choice}
        onChange={setChoice}
        options={[
          ["all", `All pages (${doc.pageCount})`],
          ...(selected.length ? [["selected", `Selected pages (${selected.length})`] as const] : []),
          ["custom", "Pages…"],
        ]}
      />
      {choice === "custom" && (
        <TextInput label="Page numbers" value={text} onChange={setText} invalid={Boolean(error)} />
      )}
      {error && <p className={styles.error}>{error}</p>}
    </div>
  );
  return { choice, pages, error, field, selected };
}

type Where = "after" | "before" | "start" | "end";

function useWhere(tabId: string) {
  const hasSelection = selectedPages(tabId).length > 0;
  const [where, setWhere] = useState<Where>(hasSelection ? "after" : "end");
  const field = (
    <Select<Where>
      label="Where"
      value={where}
      onChange={setWhere}
      options={[
        ...(hasSelection
          ? ([
              ["after", "After the selected pages"],
              ["before", "Before the selected pages"],
            ] as const)
          : []),
        ["start", "At the start"],
        ["end", "At the end"],
      ]}
    />
  );
  return { where, field };
}

function useFolder(initial: string) {
  const [folder, setFolder] = useState(initial);
  const field = (
    <div className={styles.inline}>
      <span className={styles.path} title={folder}>
        {folder || "No folder chosen"}
      </span>
      <Button
        onClick={() =>
          void chooseFolder(folder || undefined)
            .then((picked) => picked && setFolder(picked))
            .catch(() => {})
        }
      >
        Choose…
      </Button>
    </div>
  );
  return { folder, field };
}

const SIZES = [
  ["fit", "Fit each image"],
  ["a4", "A4"],
  ["letter", "Letter"],
] as const;
const MARGINS = [
  ["0", "None"],
  ["18", "Small"],
  ["36", "Normal"],
  ["72", "Wide"],
] as const;
const ORIENTATIONS = [
  ["auto", "Follow each image"],
  ["portrait", "Portrait"],
  ["landscape", "Landscape"],
] as const;

function useImageLayout() {
  const [size, setSize] = useState<ImageLayout["size"]>("fit");
  const [margin, setMargin] = useState<(typeof MARGINS)[number][0]>("0");
  const [orientation, setOrientation] = useState<ImageLayout["orientation"]>("auto");
  const layout: ImageLayout = { size, margin: Number(margin), orientation };
  const fields = (
    <>
      <Row label="Page size">
        <Select label="Page size" value={size} onChange={setSize} options={SIZES} />
      </Row>
      <Row label="Margin">
        <Select label="Margin" value={margin} onChange={setMargin} options={MARGINS} />
      </Row>
      {size !== "fit" && (
        <Row label="Orientation">
          <Select label="Orientation" value={orientation} onChange={setOrientation} options={ORIENTATIONS} />
        </Row>
      )}
    </>
  );
  return { layout, fields };
}

/** A list of files with move and remove buttons. */
function FileList({
  files,
  fixed,
  onChange,
}: {
  files: string[];
  fixed?: string;
  onChange: (files: string[]) => void;
}) {
  const move = (index: number, by: number) => {
    const next = [...files];
    const [item] = next.splice(index, 1);
    next.splice(index + by, 0, item!);
    onChange(next);
  };
  return (
    // No tooltips in the list: hidden ones still overflow it and add scrollbars.
    <ol className={styles.files}>
      {fixed && (
        <li className={styles.file}>
          <span className={styles.fileName}>{fixed}</span>
          <span className={styles.fileNote}>This document</span>
        </li>
      )}
      {files.map((file, index) => (
        <li key={`${file}-${index}`} className={styles.file}>
          <span className={styles.fileName} title={file}>
            {fileName(file)}
          </span>
          <IconButton
            icon={ArrowUp}
            small
            label={`Move ${fileName(file)} up`}
            tip={null}
            inert={index === 0}
            onClick={() => move(index, -1)}
          />
          <IconButton
            icon={ArrowDown}
            small
            label={`Move ${fileName(file)} down`}
            tip={null}
            inert={index === files.length - 1}
            onClick={() => move(index, 1)}
          />
          <IconButton
            icon={X}
            small
            label={`Remove ${fileName(file)}`}
            tip={null}
            onClick={() => onChange(files.filter((_, i) => i !== index))}
          />
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------- dialogs

function SignedDialog({ dialog }: { dialog: Of<"signed"> }) {
  const answer = (go: boolean) => {
    dialog.resolve(go);
    close();
  };
  return (
    <Dialog
      title="Change a signed document?"
      onClose={() => answer(false)}
      footer={
        <>
          <Button onClick={() => answer(false)}>Cancel</Button>
          <Button variant="primary" onClick={() => answer(true)}>
            Change pages
          </Button>
        </>
      }
    >
      <p className={styles.text}>
        <em className={styles.name}>{dialog.title}</em> is signed. If its pages change, PDF readers will show the
        signature as <strong>modified after signing</strong>.
      </p>
      <p className={styles.text}>
        The signature stays in the file. You can undo the change until you close the document; Recto asks only once
        for this document.
      </p>
    </Dialog>
  );
}

function PasswordDialog({ dialog }: { dialog: Of<"password"> }) {
  const [password, setPassword] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const answer = (value: string | null) => {
    dialog.resolve(value);
    close();
  };
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (password) answer(password);
  };
  return (
    <Dialog
      title="Password required"
      initialFocus={input}
      onClose={() => answer(null)}
      footer={<Footer action="Insert" onAction={() => submit()} disabled={!password} />}
    >
      <form onSubmit={submit} className={styles.stack}>
        <p className={styles.text}>
          <em className={styles.name}>{dialog.fileName}</em> is protected. Enter its password to insert its pages.
        </p>
        <label className={controls.field} data-invalid={dialog.wrong || undefined}>
          <input
            ref={input}
            type="password"
            value={password}
            aria-label="Password"
            aria-invalid={dialog.wrong || undefined}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {dialog.wrong && (
          <p className={styles.error} role="alert">
            That password isn't right. Try again.
          </p>
        )}
      </form>
    </Dialog>
  );
}

function InsertFileDialog({ dialog, doc }: { dialog: Of<"insertFile">; doc: DocumentInfo }) {
  const { where, field: whereField } = useWhere(dialog.tabId);
  const [all, setAll] = useState(true);
  const [text, setText] = useState("1");
  // The other file's page count is unknown until the engine reads it, so
  // ranges need both ends; the engine checks them.
  const parsed = all ? null : /[-–]\s*(?:[,;]|$)/.test(text) ? { error: "Type the last page of each range." } : parsePageList(text, 100000);
  const error = parsed && "error" in parsed ? parsed.error : null;
  const insert = () => {
    if (error) return;
    const pages = parsed && "pages" in parsed ? parsed.pages : undefined;
    const target = insertionTarget(dialog.tabId, where);
    close();
    void insertFromFile(dialog.tabId, dialog.path, target, pages);
  };
  return (
    <Dialog title="Insert pages from file" onClose={close} footer={<Footer action="Insert" onAction={insert} disabled={Boolean(error)} />}>
      <p className={styles.text}>
        Pages from <em className={styles.name}>{fileName(dialog.path)}</em> go into{" "}
        <em className={styles.name}>{doc.fileName}</em>.
      </p>
      <Row label="Where">{whereField}</Row>
      <Row label="Pages">
        <div className={styles.stack}>
          <Select<"all" | "some">
            label="Pages"
            value={all ? "all" : "some"}
            onChange={(value) => setAll(value === "all")}
            options={[
              ["all", "All pages"],
              ["some", "Pages…"],
            ]}
          />
          {!all && <TextInput label="Page numbers" value={text} onChange={setText} invalid={Boolean(error)} />}
          {error && <p className={styles.error}>{error}</p>}
        </div>
      </Row>
    </Dialog>
  );
}

function InsertImagesDialog({ dialog }: { dialog: Of<"insertImages"> }) {
  const { where, field: whereField } = useWhere(dialog.tabId);
  const { layout, fields } = useImageLayout();
  const insert = () => {
    const target = insertionTarget(dialog.tabId, where);
    close();
    void insertImages(dialog.tabId, dialog.paths, target, layout);
  };
  const count = dialog.paths.length;
  return (
    <Dialog title="Insert images" onClose={close} footer={<Footer action="Insert" onAction={insert} />}>
      <p className={styles.text}>
        {count === 1 ? (
          <>
            <em className={styles.name}>{fileName(dialog.paths[0]!)}</em> becomes a new page.
          </>
        ) : (
          `${count} images, one per page, in the order chosen.`
        )}
      </p>
      <Row label="Where">{whereField}</Row>
      {fields}
    </Dialog>
  );
}

type SplitChoice = "every" | "ranges" | "bookmarks";

function SplitDialog({ dialog, doc }: { dialog: Of<"split">; doc: DocumentInfo }) {
  const [mode, setMode] = useState<SplitChoice>("every");
  const [every, setEvery] = useState("1");
  const [ranges, setRanges] = useState(() => `1-${Math.max(1, Math.ceil(doc.pageCount / 2))}`);
  const { folder, field: folderField } = useFolder(folderOf(doc.path));
  const [pattern, setPattern] = useState(`${documentTitle(doc.path)} part {n}`);
  const count = Number(every);
  const parsedRanges = mode === "ranges" ? parseRanges(ranges, doc.pageCount) : null;
  const errors = {
    every: mode === "every" && !(Number.isInteger(count) && count >= 1) ? "Type a whole number of pages, 1 or more." : null,
    ranges: parsedRanges && "error" in parsedRanges ? parsedRanges.error : null,
    pattern: patternError(pattern, ["{n}", "{start}", "{end}"]),
    folder: folder ? null : "Choose a folder for the files.",
  };
  const blocked = Object.values(errors).some(Boolean);
  const split = () => {
    if (blocked) return;
    const how =
      mode === "every"
        ? { mode: "every" as const, count }
        : mode === "ranges" && parsedRanges && "ranges" in parsedRanges
          ? { mode: "ranges" as const, ranges: parsedRanges.ranges }
          : { mode: "bookmarks" as const };
    close();
    void splitDocument(dialog.tabId, how, folder, pattern.trim());
  };
  const parts = mode === "every" && count >= 1 ? Math.ceil(doc.pageCount / count) : null;
  return (
    <Dialog title="Split document" wide onClose={close} footer={<Footer action="Split" onAction={split} disabled={blocked} />}>
      <Row label="Split">
        <div className={styles.stack}>
          <Select<SplitChoice>
            label="Split"
            value={mode}
            onChange={setMode}
            options={[
              ["every", "Every few pages"],
              ["ranges", "By page ranges"],
              ...(doc.hasOutline ? [["bookmarks", "At top-level bookmarks"] as const] : []),
            ]}
          />
          {mode === "every" && (
            <div className={styles.inline}>
              <span>Every</span>
              <TextInput label="Pages per file" type="number" min={1} max={doc.pageCount} value={every} onChange={setEvery} width="80px" invalid={Boolean(errors.every)} />
              <span>{count === 1 ? "page" : "pages"}</span>
              {parts !== null && <span className={styles.note}>{parts === 1 ? "1 file" : `${parts} files`}</span>}
            </div>
          )}
          {mode === "ranges" && (
            <>
              <TextInput label="Page ranges" value={ranges} onChange={setRanges} invalid={Boolean(errors.ranges)} />
              <p className={styles.hint}>Each range becomes a file, for example 1-3, 4-10, 11-.</p>
            </>
          )}
          {mode === "bookmarks" && (
            <p className={styles.hint}>A new file starts at each top-level bookmark.</p>
          )}
          {!doc.hasOutline && <p className={styles.hint}>This document has no bookmarks to split at.</p>}
          {(errors.every || errors.ranges) && <p className={styles.error}>{errors.every ?? errors.ranges}</p>}
        </div>
      </Row>
      <Row label="Folder">{folderField}</Row>
      <Row
        label="File names"
        hint={errors.pattern ?? "{n} is the part number, {start} and {end} its first and last page. Recto adds .pdf."}
      >
        <TextInput label="File names" value={pattern} onChange={setPattern} invalid={Boolean(errors.pattern)} />
      </Row>
    </Dialog>
  );
}

function MergeDialog({ dialog, doc }: { dialog: Of<"merge">; doc: DocumentInfo }) {
  const [files, setFiles] = useState(dialog.paths);
  const add = () =>
    void choosePdfs(true)
      .then((picked) => picked.length && setFiles((current) => [...current, ...picked]))
      .catch(() => {});
  const merge = async () => {
    const output = await chooseOutput(besideDocument(doc, " merged"));
    if (!output) return;
    close();
    void mergeFiles(dialog.tabId, files, output);
  };
  return (
    <Dialog
      title="Merge files"
      wide
      onClose={close}
      footer={<Footer action="Merge…" onAction={() => void merge()} disabled={files.length === 0} />}
    >
      <p className={styles.text}>The files are joined in this order into a new PDF, which opens in a new tab.</p>
      <FileList files={files} fixed={doc.fileName} onChange={setFiles} />
      <Button onClick={add}>Add files…</Button>
    </Dialog>
  );
}

function ImagesToPdfDialog({ dialog }: { dialog: Of<"imagesToPdf"> }) {
  const [files, setFiles] = useState(dialog.paths);
  const { layout, fields } = useImageLayout();
  const add = () =>
    void chooseImages()
      .then((picked) => picked.length && setFiles((current) => [...current, ...picked]))
      .catch(() => {});
  const create = async () => {
    const first = files[0]!;
    const folder = folderOf(first);
    const output = await chooseOutput(`${folder ? `${folder}\\` : ""}${documentTitle(first).replace(/\.[^.]+$/, "")}.pdf`);
    if (!output) return;
    close();
    void imagesToPdf(files, output, layout);
  };
  return (
    <Dialog
      title="Images to PDF"
      wide
      onClose={close}
      footer={<Footer action="Create PDF…" onAction={() => void create()} disabled={files.length === 0} />}
    >
      <p className={styles.text}>Each image becomes a page, in this order.</p>
      <FileList files={files} onChange={setFiles} />
      <Button onClick={add}>Add images…</Button>
      <div className={styles.section}>{fields}</div>
    </Dialog>
  );
}

const DPIS = [
  ["72", "72 dpi (screen)"],
  ["96", "96 dpi"],
  ["150", "150 dpi"],
  ["300", "300 dpi (print)"],
  ["600", "600 dpi"],
] as const;

function ExportImagesDialog({ dialog, doc }: { dialog: Of<"exportImages">; doc: DocumentInfo }) {
  const pages = usePages(dialog.tabId, doc, "selected");
  const [format, setFormat] = useState<"png" | "jpeg">("png");
  const [dpi, setDpi] = useState<(typeof DPIS)[number][0]>("150");
  const { folder, field: folderField } = useFolder(folderOf(doc.path));
  const [pattern, setPattern] = useState(`${documentTitle(doc.path)} page {n}`);
  const errors = [pages.error, patternError(pattern, ["{n}"]), folder ? null : "Choose a folder for the images."];
  const blocked = errors.some(Boolean);
  const run = () => {
    if (blocked) return;
    close();
    void exportImages(dialog.tabId, {
      pages: pages.choice === "all" ? undefined : pages.pages,
      directory: folder,
      pattern: pattern.trim(),
      format,
      dpi: Number(dpi),
    });
  };
  return (
    <Dialog title="Export pages as images" wide onClose={close} footer={<Footer action="Export" onAction={run} disabled={blocked} />}>
      <Row label="Pages">{pages.field}</Row>
      <Row label="Format">
        <Select
          label="Format"
          value={format}
          onChange={setFormat}
          options={[
            ["png", "PNG (sharp text)"],
            ["jpeg", "JPEG (smaller photos)"],
          ]}
        />
      </Row>
      <Row label="Resolution">
        <Select label="Resolution" value={dpi} onChange={setDpi} options={DPIS} />
      </Row>
      <Row label="Folder">{folderField}</Row>
      <Row label="File names" hint={patternError(pattern, ["{n}"]) ?? "{n} is the page number. Recto adds the extension."}>
        <TextInput label="File names" value={pattern} onChange={setPattern} invalid={Boolean(patternError(pattern, ["{n}"]))} />
      </Row>
    </Dialog>
  );
}

const POSITIONS: readonly (readonly [StampPosition, string])[] = [
  ["topLeft", "Top left"],
  ["topCenter", "Top center"],
  ["topRight", "Top right"],
  ["center", "Center"],
  ["bottomLeft", "Bottom left"],
  ["bottomCenter", "Bottom center"],
  ["bottomRight", "Bottom right"],
];
const COLORS = [
  ["0,0,0", "Black"],
  ["128,128,128", "Gray"],
  ["192,0,0", "Red"],
  ["0,70,160", "Blue"],
] as const;
const OPACITIES = [
  ["1", "100%"],
  ["0.75", "75%"],
  ["0.5", "50%"],
  ["0.3", "30%"],
  ["0.15", "15%"],
] as const;
const ANGLES = [
  ["0", "Horizontal"],
  ["-45", "Diagonal, rising"],
  ["45", "Diagonal, falling"],
  ["-90", "Vertical"],
] as const;

/** The current page with the stamp drawn where the engine will put it. */
function StampPreview({
  doc,
  pageIndex,
  spec,
  ordinal,
  total,
}: {
  doc: DocumentInfo;
  pageIndex: number;
  spec: StampSpec;
  ordinal: number;
  total: number;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const dpr = useDevicePixelRatio();
  const page = useMemo(() => {
    const info = doc.pages[pageIndex];
    return { width: info?.width ?? 612, height: info?.height ?? 792 };
  }, [doc.pages, pageIndex]);
  const scale = Math.min(200 / page.width, 260 / page.height);
  const width = Math.round(page.width * scale);
  const height = Math.round(page.height * scale);
  const [bitmap, setBitmap] = useState<ImageBitmap | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let result: ImageBitmap | null = null;
    renderPage(
      {
        docId: doc.docId,
        pageIndex,
        scale: scale * dpr,
        generation: generationFor(doc.docId, "main").current,
        view: "main",
        revision: pageRevision(doc.docId, pageIndex),
      },
      controller.signal,
    )
      .then((image) => {
        result = image;
        setBitmap(image);
      })
      .catch(() => setBitmap(null));
    return () => {
      controller.abort();
      result?.close();
    };
  }, [doc.docId, pageIndex, scale, dpr]);

  useLayoutEffect(() => {
    const target = canvas.current;
    if (!target) return;
    target.width = Math.round(width * dpr);
    target.height = Math.round(height * dpr);
    const context = target.getContext("2d");
    if (!context) return;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, target.width, target.height);
    if (bitmap) context.drawImage(bitmap, 0, 0, target.width, target.height);
    if (!spec.text.trim() || !(spec.fontSize >= 1)) return;
    const text = stampText(spec.text, ordinal, total, spec.start);
    context.save();
    context.scale(scale * dpr, scale * dpr);
    context.font = `${spec.fontSize}px Helvetica, Arial, sans-serif`;
    const textWidth = context.measureText(text).width;
    const center = stampCenter(page, spec.position, spec.fontSize, textWidth);
    context.translate(center.x, center.y);
    context.rotate((spec.rotation * Math.PI) / 180);
    context.globalAlpha = Math.min(1, Math.max(0, spec.opacity));
    context.fillStyle = `rgb(${spec.color.join(",")})`;
    context.fillText(text, -textWidth / 2, BASELINE_OFFSET * spec.fontSize);
    context.restore();
  }, [bitmap, spec, ordinal, total, page, scale, width, height, dpr]);

  return (
    <figure className={styles.preview}>
      <canvas ref={canvas} style={{ width, height }} className={styles.previewCanvas} />
      <figcaption className={styles.note}>
        Page {doc.pages[pageIndex]?.label ?? pageIndex + 1}
      </figcaption>
    </figure>
  );
}

function StampDialog({ dialog, doc }: { dialog: Of<"stamp">; doc: DocumentInfo }) {
  const kind: StampKind = dialog.stamp;
  const defaults = STAMP_DEFAULTS[kind];
  const pages = usePages(dialog.tabId, doc, "all");
  const [text, setText] = useState(defaults.text);
  const [position, setPosition] = useState<StampPosition>(defaults.position);
  const [fontSize, setFontSize] = useState(String(defaults.fontSize));
  const [color, setColor] = useState<string>(defaults.color.join(","));
  const [opacity, setOpacity] = useState<string>(String(defaults.opacity));
  const [rotation, setRotation] = useState<string>(String(defaults.rotation));
  const [start, setStart] = useState(String(defaults.start));
  const textInput = useRef<HTMLInputElement>(null);
  const viewPage = useViews((state) => state.views[dialog.tabId]?.page ?? 0);
  const spec: StampSpec = {
    text,
    position,
    fontSize: Number(fontSize),
    color: color.split(",").map(Number) as StampSpec["color"],
    opacity: Number(opacity),
    rotation: Number(rotation),
    start: Number(start),
  };
  const error = stampError(spec) ?? pages.error;
  // Preview the first page the stamp goes on: the selection's, or the page being read.
  const list = pages.choice === "all" ? undefined : pages.pages;
  const pageIndex = list ? (list[0] ?? 0) : Math.min(pages.selected[0] ?? viewPage, doc.pageCount - 1);
  const ordinal = list ? Math.max(0, list.indexOf(pageIndex)) : pageIndex;
  const total = list ? list.length : doc.pageCount;
  const apply = () => {
    if (error) return;
    close();
    void organizeEdit(
      dialog.tabId,
      {
        kind: "stamp",
        pages: list,
        text: spec.text,
        position: spec.position,
        fontSize: spec.fontSize,
        color: spec.color,
        opacity: spec.opacity,
        rotation: spec.rotation,
        start: spec.start,
      },
      "stamps",
    );
  };
  const formats = NUMBER_FORMATS.includes(text) ? text : "custom";
  return (
    <Dialog
      title={STAMP_TITLES[kind]}
      wide
      initialFocus={kind === "numbers" ? undefined : textInput}
      onClose={close}
      footer={<Footer action="Add" onAction={apply} disabled={Boolean(error)} />}
    >
      <div className={styles.split}>
        <div className={styles.fields}>
          {kind === "numbers" ? (
            <>
              <Row label="Format">
                <div className={styles.stack}>
                  <Select
                    label="Format"
                    value={formats}
                    onChange={(value) => value !== "custom" && setText(value)}
                    options={[
                      ...NUMBER_FORMATS.map((format) => [format, stampText(format, 0, doc.pageCount)] as const),
                      ["custom", "Custom…"],
                    ]}
                  />
                  {formats === "custom" && <TextInput label="Text" value={text} onChange={setText} />}
                </div>
              </Row>
              <Row label="Start at">
                <TextInput label="Start at" type="number" min={0} value={start} onChange={setStart} width="80px" />
              </Row>
            </>
          ) : (
            <Row
              label="Text"
              hint={kind === "header" ? "{n} is the page number, {total} the number of pages." : undefined}
            >
              <TextInput label="Text" value={text} onChange={setText} inputRef={textInput} invalid={Boolean(stampError(spec)) && text.length > 0} />
            </Row>
          )}
          <Row label="Position">
            <Select label="Position" value={position} onChange={setPosition} options={POSITIONS} />
          </Row>
          <Row label="Size">
            <div className={styles.inline}>
              <TextInput label="Text size in points" type="number" min={1} max={1000} value={fontSize} onChange={setFontSize} width="80px" />
              <span>pt</span>
            </div>
          </Row>
          <Row label="Color">
            <Select label="Color" value={color} onChange={setColor} options={COLORS} />
          </Row>
          <Row label="Opacity">
            <Select label="Opacity" value={opacity} onChange={setOpacity} options={OPACITIES} />
          </Row>
          {kind === "watermark" && (
            <Row label="Angle">
              <Select label="Angle" value={rotation} onChange={setRotation} options={ANGLES} />
            </Row>
          )}
          <Row label="Pages">{pages.field}</Row>
          {error && text.length > 0 && <p className={styles.error}>{error}</p>}
          <p className={styles.hint}>You can take stamps off later with Remove stamps, or undo with Ctrl+Z.</p>
        </div>
        <StampPreview doc={doc} pageIndex={pageIndex} spec={spec} ordinal={ordinal} total={total} />
      </div>
    </Dialog>
  );
}

function RemoveStampsDialog({ dialog, doc }: { dialog: Of<"removeStamps">; doc: DocumentInfo }) {
  const pages = usePages(dialog.tabId, doc, "all");
  const remove = () => {
    if (pages.error) return;
    close();
    void organizeEdit(dialog.tabId, { kind: "removeStamps", pages: pages.choice === "all" ? undefined : pages.pages }, "stamps");
  };
  return (
    <Dialog title="Remove stamps" onClose={close} footer={<Footer action="Remove" onAction={remove} disabled={Boolean(pages.error)} />}>
      <p className={styles.text}>
        Removes the watermarks, headers, footers and page numbers Recto added. Stamps made by other apps stay.
      </p>
      <Row label="Pages">{pages.field}</Row>
    </Dialog>
  );
}

export function OrganizeDialogs() {
  const dialog = useOrganize((state) => state.dialog);
  if (!dialog) return null;
  if (dialog.kind === "signed") return <SignedDialog dialog={dialog} />;
  if (dialog.kind === "password") return <PasswordDialog dialog={dialog} />;
  if (dialog.kind === "imagesToPdf") return <ImagesToPdfDialog dialog={dialog} />;
  const tab = docTab(dialog.tabId);
  if (!tab) return <Closer />;
  const doc = tab.doc;
  switch (dialog.kind) {
    case "insertFile":
      return <InsertFileDialog dialog={dialog} doc={doc} />;
    case "insertImages":
      return <InsertImagesDialog dialog={dialog} />;
    case "split":
      return <SplitDialog dialog={dialog} doc={doc} />;
    case "merge":
      return <MergeDialog dialog={dialog} doc={doc} />;
    case "exportImages":
      return <ExportImagesDialog dialog={dialog} doc={doc} />;
    case "stamp":
      return <StampDialog key={dialog.stamp} dialog={dialog} doc={doc} />;
    case "removeStamps":
      return <RemoveStampsDialog dialog={dialog} doc={doc} />;
  }
}

/** The tab went away while its dialog was open. */
function Closer() {
  useEffect(close, []);
  return null;
}
