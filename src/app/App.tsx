// SPDX-License-Identifier: GPL-3.0-or-later
// Window layout: title bar with tabs, then the active tab's content.
import { cx, Spinner } from "../components/controls";
import { ContextMenuHost } from "../components/ContextMenu";
import { Toasts } from "../components/Toasts";
import { TitleBar } from "../chrome/TitleBar";
import { Toolbar } from "../chrome/Toolbar";
import { AppDialogs } from "../dialogs/AppDialogs";
import { ClosePromptDialog } from "../document/ClosePrompt";
import { DocumentNotices } from "../document/DocumentNotices";
import { FormBar } from "../forms/FormBar";
import { OpenError } from "../dialogs/OpenError";
import { PasswordDialog } from "../dialogs/PasswordDialog";
import { SignatureDialogHost } from "../signature/SignatureDialog";
import { Sidebar } from "../sidebar/Sidebar";
import { StartScreen } from "../start/StartScreen";
import { useSettings } from "../stores/settings";
import { activeTab, useTabs, type DocTab } from "../stores/tabs";
import { useViews } from "../stores/views";
import { Viewer } from "../viewer/Viewer";
import { FindBar } from "../find/FindBar";
import { OrganizeView } from "../organize/OrganizeView";
import { OrganizeDialogs } from "../organize/OrganizeDialogs";
import { useUi } from "./ui";
import styles from "./App.module.css";

function DocumentTab({ tab }: { tab: DocTab }) {
  const view = useViews((state) => state.views[tab.id]);
  const fullscreen = useUi((state) => state.fullscreen);
  const doc = tab.status === "ready" ? tab.doc : undefined;

  if (tab.status === "error") {
    return <OpenError tab={tab} />;
  }

  if (!doc || !view) {
    return (
      <div className={styles.tabBody}>
        {!fullscreen && <Toolbar tabId={tab.id} />}
        <div className={styles.waiting}>
          {tab.status === "opening" && <Spinner label={`Opening ${tab.title}`} />}
        </div>
        {/* Tab-modal: dims this tab's toolbar and canvas, not the title bar. */}
        {tab.status === "password" && <PasswordDialog tab={tab} />}
      </div>
    );
  }

  const sidebar = view.sidebarOpen && view.mode !== "organize" && !fullscreen;
  return (
    <div className={styles.tabBody}>
      {!fullscreen && <Toolbar tabId={tab.id} doc={doc} view={view} />}
      {!fullscreen && (
        <DocumentNotices tab={tab} doc={doc}>
          <FormBar tab={tab} doc={doc} view={view} />
        </DocumentNotices>
      )}
      <div className={styles.workspace}>
        {sidebar && <Sidebar tabId={tab.id} doc={doc} view={view} />}
        <main className={styles.stage} aria-label="Document">
          {view.mode === "organize" ? (
            <OrganizeView key={doc.docId} tabId={tab.id} doc={doc} view={view} />
          ) : (
            <>
              <Viewer key={doc.docId} tabId={tab.id} doc={doc} view={view} />
              <FindBar tabId={tab.id} docId={doc.docId} />
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function DropOverlay({ count }: { count: number }) {
  return (
    <div className={styles.drop} aria-live="polite">
      <span className={styles.dropLabel}>{count > 1 ? `Drop to open ${count} files` : "Drop to open"}</span>
    </div>
  );
}

export function App() {
  const tab = useTabs((state) => activeTab(state));
  const darkPages = useSettings((state) => state.darkPages);
  const fullscreen = useUi((state) => state.fullscreen);
  const dropCount = useUi((state) => state.dropCount);

  return (
    <div className={cx(styles.app, darkPages && "dark-pages", fullscreen && styles.fullscreen)}>
      {!fullscreen && <TitleBar />}
      <div className={styles.content} role="tabpanel" aria-label={tab?.kind === "doc" ? tab.title : "Start"}>
        {tab?.kind === "doc" ? <DocumentTab key={tab.id} tab={tab} /> : <StartScreen key={tab?.id} />}
        <Toasts />
      </div>
      <AppDialogs />
      <SignatureDialogHost />
      <OrganizeDialogs />
      <ClosePromptDialog />
      <ContextMenuHost />
      {dropCount > 0 && <DropOverlay count={dropCount} />}
    </div>
  );
}
