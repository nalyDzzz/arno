// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, test } from "vitest";
import { useOrganize } from "./store";

afterEach(() => useOrganize.setState({ dialog: null }));

describe("awaited dialogs", () => {
  test("closing a password dialog unanswered answers null", async () => {
    const answer = new Promise<string | null>((resolve) =>
      useOrganize.getState().openDialog({ kind: "password", fileName: "a.pdf", wrong: false, resolve }),
    );
    useOrganize.getState().closeDialog();
    await expect(answer).resolves.toBeNull();
    expect(useOrganize.getState().dialog).toBeNull();
  });

  test("replacing a signed confirmation answers no", async () => {
    const answer = new Promise<boolean>((resolve) =>
      useOrganize.getState().openDialog({ kind: "signed", title: "a.pdf", certified: false, resolve }),
    );
    useOrganize.getState().openDialog({ kind: "split", tabId: "t1" });
    await expect(answer).resolves.toBe(false);
    expect(useOrganize.getState().dialog?.kind).toBe("split");
  });

  test("an answer given before closing wins", async () => {
    let resolve!: (password: string | null) => void;
    const answer = new Promise<string | null>((r) => (resolve = r));
    useOrganize.getState().openDialog({ kind: "password", fileName: "a.pdf", wrong: false, resolve });
    resolve("secret");
    useOrganize.getState().closeDialog();
    await expect(answer).resolves.toBe("secret");
  });
});
