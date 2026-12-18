// SPDX-License-Identifier: GPL-3.0-or-later
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { CommentAuthor } from "./Comments";

test("comments omit the entire author line for anonymous annotations", () => {
  expect(renderToStaticMarkup(<CommentAuthor author="" />)).toBe("");
  expect(renderToStaticMarkup(<CommentAuthor author="  " />)).toBe("");
  expect(renderToStaticMarkup(<CommentAuthor author="Sam" />)).toContain(">Sam</span>");
});
