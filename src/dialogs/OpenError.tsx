// SPDX-License-Identifier: GPL-3.0-or-later
// In-tab message for a file that cannot be opened (DESIGN.md 2.9).
import { FileWarning } from "lucide-react";
import { Button, Icon } from "../components/controls";
import { useTabs, type DocTab } from "../stores/tabs";
import { openErrorReason } from "./format";
import styles from "./dialogs.module.css";

export function OpenError({ tab }: { tab: DocTab }) {
  const { load, closeTab } = useTabs.getState();
  return (
    <div className={styles.openError} role="alert">
      <span className={styles.openErrorIcon}>
        <Icon icon={FileWarning} size={32} />
      </span>
      <h2 className={styles.openErrorTitle}>Recto couldn't open this file</h2>
      <p className={styles.openErrorReason}>{openErrorReason(tab.error)}</p>
      <p className={styles.openErrorPath} title={tab.path}>
        {tab.path}
      </p>
      <div className={styles.openErrorActions}>
        <Button variant="primary" onClick={() => void load(tab.id)} autoFocus>
          Try again
        </Button>
        <Button onClick={() => closeTab(tab.id)}>Close tab</Button>
      </div>
    </div>
  );
}
