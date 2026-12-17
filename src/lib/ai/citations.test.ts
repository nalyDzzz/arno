// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { parseCitations } from "./citations";

it.each(["-", "–"])("splits multiple references with %s", (dash) => {
  const range = `[pp. 12${dash}14]`;
  expect(parseCitations(`See [p. 3]${range}.`)).toEqual([
    { kind: "text", text: "See " },
    { kind: "citation", text: "[p. 3]", from: 3, to: 3 },
    { kind: "citation", text: range, from: 12, to: 14 },
    { kind: "text", text: "." },
  ]);
});
it("leaves malformed references alone", () => {
  const text =
    "[p. 0] [p. 2-3] [pp. 4–3] [pp. 7] [p. 9007199254740992] [[p. 2]] [p. x]";
  expect(parseCitations(text)).toEqual([{ kind: "text", text }]);
  expect(parseCitations("")).toEqual([]);
});
