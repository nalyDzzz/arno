// SPDX-License-Identifier: GPL-3.0-or-later
// Tab-modal password prompt (DESIGN.md 2.9). The password goes straight to
// the engine and is never stored or logged.
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, IconButton, Spinner } from "../components/controls";
import { Dialog } from "../components/Dialog";
import { fileName } from "../lib/paths";
import { useTabs, type DocTab } from "../stores/tabs";
import controls from "../components/controls.module.css";
import styles from "./dialogs.module.css";

export function PasswordDialog({ tab }: { tab: DocTab }) {
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { load, closeTab } = useTabs.getState();
  const busy = Boolean(tab.unlocking);

  // A wrong password selects the text so it can be retyped.
  useEffect(() => {
    if (tab.passwordError && !tab.unlocking) {
      input.current?.focus();
      input.current?.select();
    }
  }, [tab.passwordError, tab.unlocking]);

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    if (!password || busy) return;
    void load(tab.id, password);
  };

  return (
    <Dialog
      inline
      title="Password required"
      initialFocus={input}
      onClose={() => closeTab(tab.id)}
      footer={
        <>
          <Button variant="primary" disabled={!password || busy} onClick={() => submit()}>
            {busy ? <Spinner label="Checking password" /> : null}
            Open
          </Button>
          <Button onClick={() => closeTab(tab.id)}>Cancel</Button>
        </>
      }
    >
      <form onSubmit={submit} className={styles.form}>
        <p className={styles.text}>
          <em className={styles.file}>{fileName(tab.path)}</em> is protected. Enter its password to open it.
        </p>
        <label
          className={controls.field}
          data-invalid={tab.passwordError || undefined}
        >
          <input
            ref={input}
            type={visible ? "text" : "password"}
            value={password}
            aria-label="Password"
            aria-invalid={tab.passwordError || undefined}
            aria-describedby={tab.passwordError ? `${tab.id}-password-error` : undefined}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
          />
          <IconButton
            icon={visible ? EyeOff : Eye}
            small
            label={visible ? "Hide password" : "Show password"}
            tipAlign="end"
            className={styles.reveal}
            onClick={() => setVisible((value) => !value)}
          />
        </label>
        {tab.passwordError && (
          <p id={`${tab.id}-password-error`} className={styles.error} role="alert">
            That password is incorrect.
          </p>
        )}
      </form>
    </Dialog>
  );
}
