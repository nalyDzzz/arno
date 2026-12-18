// SPDX-License-Identifier: GPL-3.0-or-later
// Window-modal dialogs: Settings, Keyboard shortcuts, Document properties
// and About. Which one is open lives in the ui store.
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { useUi } from "../app/ui";
import { Button, Field, Segmented } from "../components/controls";
import { Dialog } from "../components/Dialog";
import { FlattenFormDialog } from "../forms/FormBar";
import { appVersion } from "../lib/api/app";
import { externalLink, openExternal, visibleUri } from "../lib/api/links";
import { showToast } from "../stores/toasts";
import type { DocumentInfo } from "../lib/api/types";
import { BINDINGS } from "../shortcuts/bindings";
import { formatKeys } from "../shortcuts/keymap";
import { useSettings, type Theme } from "../stores/settings";
import { activeTab, useTabs } from "../stores/tabs";
import { ArnoMark } from "../start/StartScreen";
import { formatBytes, formatPdfDate } from "./format";
import styles from "./dialogs.module.css";

function CloseFooter({ onClose }: { onClose: () => void }) {
  return (
    <Button variant="primary" onClick={onClose}>
      Close
    </Button>
  );
}

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const author = useSettings((state) => state.commentAuthor);
  const theme = useSettings((state) => state.theme);
  const darkPages = useSettings((state) => state.darkPages);
  return (
    <Dialog title="Settings" onClose={onClose} footer={<CloseFooter onClose={onClose} />}>
      <div className={styles.settingRow}>
        <div>
          <div className={styles.settingLabel}>Theme</div>
          <div className={styles.settingHint}>System follows the Windows app mode.</div>
        </div>
        <Segmented<Theme>
          label="Theme"
          value={theme}
          onChange={(value) => useSettings.getState().setTheme(value)}
          items={[
            { value: "system", label: "System" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
        />
      </div>
      <label className={styles.settingRow}>
        <div>
          <div className={styles.settingLabel}>Dark pages</div>
          <div className={styles.settingHint}>Shows pages light on dark. Photos invert too.</div>
        </div>
        <input
          type="checkbox"
          role="switch"
          className={styles.switch}
          checked={darkPages}
          onChange={(event) => useSettings.getState().setDarkPages(event.target.checked)}
        />
      </label>
      <div className={styles.settingRow}>
        <div>
          <label className={styles.settingLabel} htmlFor="comment-author">Name shown on your comments</label>
          <div className={styles.settingHint} id="author-hint">Comments are saved without a name until you set one.</div>
        </div>
        <Field>
          <input id="comment-author" aria-describedby="author-hint" value={author}
            onChange={(event) => useSettings.getState().setCommentAuthor(event.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

const EXTRA_SHORTCUTS: [string, string][] = [
  ["Temporary hand", "Hold Space"],
  ["Zoom around the pointer", "Ctrl+wheel, pinch"],
];

function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const rows: [string, string][] = BINDINGS.filter((binding) => binding.label).map((binding) => [
    binding.label!,
    binding.keys.map(formatKeys).join(", "),
  ]);
  const tabs = rows.findIndex(([label]) => label.startsWith("Go to tab"));
  if (tabs >= 0) rows[tabs] = ["Go to tab 1–8", "Ctrl+1…8"];
  return (
    <Dialog title="Keyboard shortcuts" wide onClose={onClose} footer={<CloseFooter onClose={onClose} />}>
      <dl className={styles.shortcuts}>
        {[...rows, ...EXTRA_SHORTCUTS].map(([label, keys]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>
              {keys.split(", ").map((combo) => (
                <kbd key={combo}>{combo}</kbd>
              ))}
            </dd>
          </Fragment>
        ))}
      </dl>
    </Dialog>
  );
}

function PropertyList({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className={styles.properties}>
      {rows
        .filter(([, value]) => value !== undefined && value !== "")
        .map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
    </dl>
  );
}

function PropertiesDialog({ doc, onClose }: { doc: DocumentInfo; onClose: () => void }) {
  const meta = doc.metadata;
  return (
    <Dialog title="Document properties" wide onClose={onClose} footer={<CloseFooter onClose={onClose} />}>
      <PropertyList
        rows={[
          ["File", doc.fileName],
          ["Location", <span className={styles.selectable}>{doc.path}</span>],
          ["Size", formatBytes(doc.fileSize)],
          ["Pages", String(doc.pageCount)],
          ["PDF version", doc.pdfVersion],
          ["Title", meta.title],
          ["Author", meta.author],
          ["Subject", meta.subject],
          ["Keywords", meta.keywords],
          ["Created", formatPdfDate(meta.creationDate)],
          ["Modified", formatPdfDate(meta.modDate)],
          ["Application", meta.creator],
          ["PDF producer", meta.producer],
          ["Password protected", doc.isEncrypted ? "Yes" : "No"],
          ["Form fields", doc.hasForm ? "Yes" : "No"],
        ]}
      />
    </Dialog>
  );
}

function AboutDialog({ onClose }: { onClose: () => void }) {
  const [version, setVersion] = useState("");
  useEffect(() => {
    void appVersion().then(setVersion);
  }, []);
  return (
    <Dialog title="About Arno" onClose={onClose} footer={<CloseFooter onClose={onClose} />}>
      <div className={styles.about}>
        <span className={styles.aboutMark}>
          <ArnoMark size={40} />
        </span>
        <div>
          <p className={styles.text}>Arno{version && ` ${version}`}</p>
          <p className={styles.settingHint}>
            A lightweight PDF reader. Free software under the GNU GPL, version 3 or later. Pages are
            rendered with PDFium.
          </p>
        </div>
      </div>
    </Dialog>
  );
}

/** DESIGN.md 2.7: external links ask first, showing the full URL. */
function OpenLinkDialog({ uri, onClose }: { uri: string; onClose: () => void }) {
  const link = externalLink(uri);
  const mail = link?.mail;
  const open = () => {
    onClose();
    if (!link) return;
    openExternal(link.url).catch(() =>
      showToast({ kind: "error", text: mail ? "Arno couldn't start your email app." : "Arno couldn't open the link in your browser." }),
    );
  };
  return (
    <Dialog
      title="Open this link?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!link} onClick={open}>
            {mail ? "Write email" : "Open link"}
          </Button>
        </>
      }
    >
      <p className={styles.text}>
        {link
          ? mail
            ? "It opens a new message in your email app."
            : "It opens in your web browser, outside Arno."
          : "Arno opens only web and email links."}
      </p>
      {/* Show what will open, after normalization: never the raw text. */}
      {link && <p className={styles.linkTarget}>{link.target}</p>}
      <p className={styles.link}>{link ? link.url : visibleUri(uri)}</p>
    </Dialog>
  );
}

export function AppDialogs() {
  const dialog = useUi((state) => state.dialog);
  const link = useUi((state) => state.link);
  const close = useUi((state) => state.closeDialog);
  const tab = useTabs((state) => activeTab(state));
  const doc = tab?.kind === "doc" ? tab.doc : undefined;

  switch (dialog) {
    case "settings":
      return <SettingsDialog onClose={close} />;
    case "shortcuts":
      return <ShortcutsDialog onClose={close} />;
    case "about":
      return <AboutDialog onClose={close} />;
    case "properties":
      return doc ? <PropertiesDialog doc={doc} onClose={close} /> : null;
    case "openLink":
      return link ? <OpenLinkDialog uri={link} onClose={close} /> : null;
    case "flattenForm":
      return doc ? <FlattenFormDialog doc={doc} onClose={close} /> : null;
    default:
      return null;
  }
}
