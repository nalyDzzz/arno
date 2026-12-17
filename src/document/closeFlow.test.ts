// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import {
  closeTabsFlow,
  windowCloseFlow,
  type PromptChoice,
  type PromptDoc,
  type WindowCloseDeps,
} from "./closeFlow";

function fakes(options: {
  dirty?: string[];
  recovered?: string[];
  choice?: PromptChoice;
  saveFails?: string[];
  confirmErrors?: unknown[];
}) {
  const log: string[] = [];
  const prompts: { docs: PromptDoc[]; kind: string }[] = [];
  const confirmErrors = [...(options.confirmErrors ?? [])];
  const deps: WindowCloseDeps = {
    needsDecision: (ids) =>
      ids
        .filter((id) => options.dirty?.includes(id) || options.recovered?.includes(id))
        .map((id) => ({ tabId: id, title: `Doc ${id}`, recovered: options.recovered?.includes(id) })),
    tabsFor: (docIds) => docIds.map((id) => ({ tabId: `tab-${id}`, title: `Doc ${id}` })),
    prompt: async (docs, kind) => {
      prompts.push({ docs, kind });
      return options.choice ?? "cancel";
    },
    save: async (id) => {
      log.push(`save ${id}`);
      return !options.saveFails?.includes(id);
    },
    closeTab: async (id, discard) => {
      log.push(`close ${id}${discard ? " discard" : ""}`);
    },
    confirm: async (requestId) => {
      log.push(`confirm ${requestId}`);
      const error = confirmErrors.shift();
      if (error) throw error;
    },
    requestClose: async () => {
      log.push("request close");
    },
  };
  return { deps, log, prompts };
}

describe("closing tabs", () => {
  test("clean tabs close without asking", async () => {
    const { deps, log, prompts } = fakes({});
    expect(await closeTabsFlow(["a", "b"], deps)).toBe(true);
    expect(prompts).toHaveLength(0);
    expect(log).toEqual(["close a", "close b"]);
  });

  test("asks once for every tab with unsaved changes; cancel keeps them all open", async () => {
    const { deps, log, prompts } = fakes({ dirty: ["a", "c"], choice: "cancel" });
    expect(await closeTabsFlow(["a", "b", "c"], deps)).toBe(false);
    expect(prompts).toEqual([{ kind: "tab", docs: [expect.objectContaining({ tabId: "a" }), expect.objectContaining({ tabId: "c" })] }]);
    expect(log).toEqual([]);
  });

  test("save saves each dirty tab, then closes all", async () => {
    const { deps, log } = fakes({ dirty: ["a"], choice: "save" });
    expect(await closeTabsFlow(["a", "b"], deps)).toBe(true);
    expect(log).toEqual(["save a", "close a", "close b"]);
  });

  test("a failed save closes nothing", async () => {
    const { deps, log } = fakes({ dirty: ["a", "b"], choice: "save", saveFails: ["b"] });
    expect(await closeTabsFlow(["a", "b"], deps)).toBe(false);
    expect(log).toEqual(["save a", "save b"]);
  });

  test("don't save discards only the tabs that asked", async () => {
    const { deps, log } = fakes({ dirty: ["a"], recovered: ["r"], choice: "discard" });
    expect(await closeTabsFlow(["a", "b", "r"], deps)).toBe(true);
    expect(log).toEqual(["close a discard", "close b", "close r discard"]);
  });
});

describe("closing the window", () => {
  const request = { docIds: ["1", "2"], requestId: "req-1" };

  test("cancel leaves the window open and tells the engine nothing", async () => {
    const { deps, log, prompts } = fakes({ choice: "cancel" });
    expect(await windowCloseFlow(request, deps)).toBe("cancelled");
    expect(prompts[0]).toMatchObject({ kind: "window" });
    expect(prompts[0]!.docs.map((doc) => doc.tabId)).toEqual(["tab-1", "tab-2"]);
    expect(log).toEqual([]);
  });

  test("don't save confirms the request the prompt was shown for", async () => {
    const { deps, log } = fakes({ choice: "discard" });
    expect(await windowCloseFlow(request, deps)).toBe("closed");
    expect(log).toEqual(["confirm req-1"]);
  });

  test("save saves every document before confirming", async () => {
    const { deps, log } = fakes({ choice: "save" });
    expect(await windowCloseFlow(request, deps)).toBe("closed");
    expect(log).toEqual(["save tab-1", "save tab-2", "confirm req-1"]);
  });

  test("a failed save keeps the window open", async () => {
    const { deps, log } = fakes({ choice: "save", saveFails: ["tab-2"] });
    expect(await windowCloseFlow(request, deps)).toBe("failed");
    expect(log).toEqual(["save tab-1", "save tab-2"]);
  });

  test("a stale confirm (the documents changed after the prompt) asks the engine again", async () => {
    const stale = { code: "unsavedChanges", message: "The document changed. Request close again." };
    const { deps, log } = fakes({ choice: "discard", confirmErrors: [stale] });
    expect(await windowCloseFlow(request, deps)).toBe("retried");
    expect(log).toEqual(["confirm req-1", "request close"]);
  });

  test("other confirm failures surface", async () => {
    const { deps } = fakes({ choice: "discard", confirmErrors: [{ code: "internal", message: "boom" }] });
    await expect(windowCloseFlow(request, deps)).rejects.toMatchObject({ code: "internal" });
  });
});
