// SPDX-License-Identifier: GPL-3.0-or-later
// Quiet info lines under the toolbar for what the reader should know about
// the open document before changing it. Each can be dismissed for the tab.
import { Info, TriangleAlert, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Button, Icon, IconButton, cx } from "../components/controls";
import type { DocumentInfo } from "../lib/api/types";
import type { DocTab } from "../stores/tabs";
import { requestCloseTab } from "./closing";
import { documentNotices, type Notice, type NoticeId } from "./notices";
import { scanSignatureFields, useDocFacts } from "./pageEdits";
import { useEdits } from "../stores/edits";
import { saveTab } from "./save";
import styles from "./document.module.css";

const dismissed = new Map<string, Set<NoticeId>>();

function persistent(id: NoticeId) {
  return id === "recovered" || id === "removedContent";
}

/**
 * HOOK(qpdf): "Save clean copy" rewrites the file without the earlier
 * revisions (qpdf --linearize or a full rewrite), so removed content is
 * really gone. qpdf isn't part of Recto yet; until it is, this returns
 * nothing and the notice only explains. Turn it on by setting
 * CLEAN_COPY_AVAILABLE and calling the engine's clean-save command here.
 */
const CLEAN_COPY_AVAILABLE = false;
function SaveCleanCopy({ tabId }: { tabId: string }) {
  if (!CLEAN_COPY_AVAILABLE) return null;
  return (
    <Button variant="subtle" onClick={() => void saveTab(tabId, { as: true })}>
      Save clean copy…
    </Button>
  );
}

export function NoticeLine({
  tone,
  children,
  actions,
  onDismiss,
  label,
}: {
  tone: Notice["tone"];
  children: ReactNode;
  actions?: ReactNode;
  onDismiss?: () => void;
  label?: string;
}) {
  return (
    <div className={cx(styles.notice, tone === "warning" && styles.warning)} role="status" aria-label={label}>
      <span className={styles.noticeIcon}>
        <Icon icon={tone === "warning" ? TriangleAlert : Info} />
      </span>
      <span className={styles.noticeText}>{children}</span>
      {actions && <span className={styles.noticeActions}>{actions}</span>}
      {onDismiss && (
        <IconButton icon={X} small label="Dismiss" tipAlign="end" className={styles.noticeClose} onClick={onDismiss} />
      )}
    </div>
  );
}

export function DocumentNotices({ tab, doc, children }: { tab: DocTab; doc: DocumentInfo; children?: ReactNode }) {
  const signatureFields = useDocFacts((state) => state.signatureFields[doc.docId] ?? 0);
  const removedContentRecoverable = useEdits((state) => Boolean(state.docs[doc.docId]?.removedContentRecoverable));
  const [hidden, setHidden] = useState<Set<NoticeId>>(() => dismissed.get(tab.id) ?? new Set());

  useEffect(() => {
    void scanSignatureFields(doc);
  }, [doc]);

  const notices = documentNotices({
    doc,
    recovered: Boolean(tab.recovered),
    signatureFields,
    removedContentRecoverable,
  }).filter((notice) => !hidden.has(notice.id));
  if (notices.length === 0 && !children) return null;

  const dismiss = (id: NoticeId) => {
    const next = new Set(hidden).add(id);
    dismissed.set(tab.id, next);
    setHidden(next);
  };

  return (
    <div className={styles.notices} data-region="notices">
      {notices.map((notice) => (
        <NoticeLine
          key={notice.id}
          tone={notice.tone}
          // Recovered copies and recoverable removed content stay until resolved.
          onDismiss={persistent(notice.id) ? undefined : () => dismiss(notice.id)}
          actions={
            notice.id === "removedContent" ? (
              <SaveCleanCopy tabId={tab.id} />
            ) : notice.id === "recovered" ? (
              <>
                <Button variant="subtle" onClick={() => void saveTab(tab.id, { as: true })}>
                  Save as…
                </Button>
                <Button variant="subtle" onClick={() => requestCloseTab(tab.id)}>
                  Close
                </Button>
              </>
            ) : undefined
          }
        >
          {notice.text}
        </NoticeLine>
      ))}
      {children}
    </div>
  );
}
