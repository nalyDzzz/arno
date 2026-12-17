// SPDX-License-Identifier: GPL-3.0-or-later
// Start tab (DESIGN.md 2.8): open a file, or pick one of the recent files.
import { Ellipsis, FileClock, FolderOpen, Pin, Search, X } from "lucide-react";
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { Button, Field, Icon, IconButton, cx } from "../components/controls";
import { Dialog } from "../components/Dialog";
import { formatBytes } from "../dialogs/format";
import { useRecovery, type RecoveryOffer } from "../document/recovery";
import { Menu, useMenu, type MenuEntry } from "../components/Menu";
import { pdfExists, showInFolder } from "../lib/api/files";
import { documentTitle, folderOf, pathKey, splitForMiddleEllipsis } from "../lib/paths";
import { formatOpened, groupRecents, useRecents, type RecentFile } from "../stores/recents";
import { useTabs } from "../stores/tabs";
import { openFileDialog } from "../app/commands";
import styles from "./StartScreen.module.css";

/** Recto's mark: a left page in outline and a filled right page. */
export function RectoMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M11 5.5 4.6 4.1A1 1 0 0 0 3.4 5.1v13.2a1 1 0 0 0 .8 1l6.8 1.5" />
      <path d="M13 5.5l6.4-1.4a1 1 0 0 1 1.2 1v13.2a1 1 0 0 1-.8 1L13 20.8z" fill="currentColor" />
    </svg>
  );
}

function MiddleEllipsis({ text, className }: { text: string; className?: string }) {
  const [head, tail] = splitForMiddleEllipsis(text, 12);
  return (
    <span className={cx(styles.middle, className)} title={text}>
      <span className={styles.head}>{head}</span>
      {tail && <span className={styles.tail}>{tail}</span>}
    </span>
  );
}

function pageCountText(count: number) {
  return count === 1 ? "1 page" : `${count} pages`;
}

function RecentRow({ file, missing, now }: { file: RecentFile; missing: boolean; now: number }) {
  const menu = useMenu();
  const recents = useRecents.getState();
  const title = documentTitle(file.path);
  const folder = folderOf(file.path);
  const open = () => {
    if (!missing) useTabs.getState().openPaths([file.path]);
  };
  const items: MenuEntry[] = [
    { id: "open", label: "Open", disabled: missing, onSelect: open },
    { id: "folder", label: "Show in folder", disabled: missing, onSelect: () => void showInFolder(file.path) },
    { id: "copy", label: "Copy path", onSelect: () => void navigator.clipboard.writeText(file.path) },
    { type: "separator", id: "s" },
    { id: "remove", label: "Remove from list", onSelect: () => recents.remove(file.path) },
  ];
  const onKeyDown = (event: KeyboardEvent<HTMLLIElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") {
      event.preventDefault();
      open();
    } else if (event.key === "Delete") {
      event.preventDefault();
      recents.remove(file.path);
    }
  };
  const description = missing
    ? `${title}, file not found`
    : `${title}, ${folder}, opened ${formatOpened(file.lastOpened, now)}, ${pageCountText(file.pageCount)}`;

  return (
    <li
      className={cx(styles.row, missing && styles.missing)}
      tabIndex={0}
      aria-label={description}
      data-recent-row
      onClick={open}
      onKeyDown={onKeyDown}
      title={file.path}
    >
      <span className={styles.mini}>{file.thumb && <img src={file.thumb} alt="" draggable={false} />}</span>
      <span className={styles.names}>
        <span className={styles.name}>{title}</span>
        {missing ? (
          <span className={cx(styles.path, styles.notFound)}>
            <MiddleEllipsis text={`File not found: ${folder}`} />
          </span>
        ) : (
          <MiddleEllipsis text={folder} className={styles.path} />
        )}
      </span>
      <span className={styles.meta}>{file.lastOpened ? formatOpened(file.lastOpened, now) : ""}</span>
      <span className={styles.meta}>{file.pageCount ? pageCountText(file.pageCount) : ""}</span>
      <span className={styles.actions} onClick={(event) => event.stopPropagation()}>
        {missing ? (
          <IconButton
            icon={X}
            small
            label="Remove from list"
            onClick={() => recents.remove(file.path)}
          />
        ) : (
          <IconButton
            icon={Pin}
            small
            label={file.pinned ? "Unpin" : "Pin"}
            pressed={file.pinned}
            className={styles.pin}
            onClick={() => recents.togglePin(file.path)}
          />
        )}
        <IconButton
          icon={Ellipsis}
          small
          label="More"
          tipAlign="end"
          aria-haspopup="menu"
          aria-expanded={Boolean(menu.anchor)}
          onClick={(event) => menu.toggle(event.currentTarget)}
        />
        {/* Inside the actions so menu clicks don't bubble (through the portal) to the row. */}
        {menu.anchor && (
          <Menu anchor={menu.anchor} label={`${title} actions`} align="end" items={items} onClose={menu.close} />
        )}
      </span>
    </li>
  );
}

/** Up/Down move between rows of both groups. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const target = event.target as HTMLElement;
  if (!target.matches("[data-recent-row]")) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-recent-row]")];
  const index = rows.indexOf(target);
  const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (next) {
    event.preventDefault();
    next.focus();
  }
}

/** Unsaved work Recto kept when a document closed unexpectedly. */
function RecoveredSection({ offers }: { offers: RecoveryOffer[] }) {
  const [pending, setPending] = useState<RecoveryOffer | null>(null);
  const { open, discard } = useRecovery.getState();
  return (
    <section className={styles.recovered} aria-labelledby="recovered-heading">
      {pending && (
        <Dialog title="Discard recovered changes?" onClose={() => setPending(null)} footer={
          <>
            <Button onClick={() => setPending(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => { setPending(null); void discard(pending); }}>Discard</Button>
          </>
        }>
          <p>This permanently deletes the recovered copy of {pending.title} from {new Date(pending.modified).toLocaleString()}. The original file stays unchanged.</p>
        </Dialog>
      )}
      <h2 className={styles.heading} id="recovered-heading">
        Recovered changes
      </h2>
      <p className={styles.recoveredHint}>
        Recto kept these unsaved changes when a document closed unexpectedly. Open one to check it, then save it to
        keep it.
      </p>
      <ul className={styles.list} onKeyDown={moveBetweenRows}>
        {offers.map((offer) => (
          <li
            key={offer.path}
            className={cx(styles.row, styles.recoveredRow)}
            tabIndex={0}
            data-recent-row
            aria-label={`${offer.title}, recovered changes`}
            title={offer.originalPath ?? offer.path}
            onClick={() => open(offer)}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter") {
                event.preventDefault();
                open(offer);
              }
            }}
          >
            <span className={styles.recoveredIcon}>
              <Icon icon={FileClock} size={20} />
            </span>
            <span className={styles.names}>
              <span className={styles.name}>{offer.title} · {new Date(offer.modified).toLocaleString()} · {formatBytes(offer.size)}</span>
              {offer.originalPath ? (
                <MiddleEllipsis text={`From ${folderOf(offer.originalPath)}`} className={styles.path} />
              ) : (
                <span className={styles.path}>Original location unknown</span>
              )}
            </span>
            <span className={styles.recoveredActions} onClick={(event) => event.stopPropagation()}>
              <Button onClick={() => open(offer)}>Open</Button>
              <Button variant="subtle" onClick={() => setPending(offer)}>
                Discard
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function StartScreen() {
  const offers = useRecovery((state) => state.offers);
  const files = useRecents((state) => state.files);
  const missing = useRecents((state) => state.missing);
  const [filter, setFilter] = useState("");
  const groups = useMemo(() => groupRecents(files, filter), [files, filter]);
  const [now] = useState(() => Date.now());

  // Check which recent files still exist whenever the Start screen shows.
  const paths = files.map((file) => file.path).join("\n");
  useEffect(() => {
    let cancelled = false;
    for (const path of paths ? paths.split("\n") : []) {
      void pdfExists(path).then((exists) => {
        if (!cancelled) useRecents.getState().setMissing(path, !exists);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [paths]);

  const isMissing = (file: RecentFile) => Boolean(missing[pathKey(file.path)]);
  const empty = files.length === 0;
  const noMatches = !empty && groups.pinned.length === 0 && groups.recent.length === 0;

  return (
    <section className={styles.start} aria-label="Start" data-region="start">
      <div className={styles.inner}>
        <div className={styles.brand}>
          <span className={styles.mark}>
            <RectoMark />
          </span>
          Recto
        </div>
        <div className={styles.openRow}>
          <Button
            variant="primary"
            large
            icon={FolderOpen}
            aria-keyshortcuts="Control+O"
            onClick={() => void openFileDialog()}
          >
            Open file…
          </Button>
          <span>Or drop PDFs anywhere in this window.</span>
        </div>
        {offers.length > 0 && <RecoveredSection offers={offers} />}
        <div className={styles.recentHead}>
          <h2 className={styles.heading}>Recent files</h2>
          {!empty && (
            <Field icon={Search} className={styles.filter}>
              <input
                type="search"
                value={filter}
                placeholder="Filter recent files"
                aria-label="Filter recent files"
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && filter) {
                    event.preventDefault();
                    event.stopPropagation();
                    setFilter("");
                  }
                }}
              />
            </Field>
          )}
        </div>
        {empty && <p className={styles.empty}>Files you open will show up here.</p>}
        {noMatches && <p className={styles.empty}>No recent files match “{filter.trim()}”.</p>}
        <div onKeyDown={moveBetweenRows}>
          {groups.pinned.length > 0 && (
            <>
              <div className={styles.groupLabel} id="recent-pinned">
                Pinned
              </div>
              <ul className={styles.list} aria-labelledby="recent-pinned">
                {groups.pinned.map((file) => (
                  <RecentRow key={file.path} file={file} missing={isMissing(file)} now={now} />
                ))}
              </ul>
            </>
          )}
          {groups.recent.length > 0 && (
            <>
              <div className={styles.groupLabel} id="recent-recent">
                Recent
              </div>
              <ul className={styles.list} aria-labelledby="recent-recent">
                {groups.recent.map((file) => (
                  <RecentRow key={file.path} file={file} missing={isMissing(file)} now={now} />
                ))}
              </ul>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
