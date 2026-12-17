import { expect, test } from "bun:test";

import { isArtifactPath, artifactPath } from "./artifact-route";
import { htmlPreviewKey, previewKey, previewKeys } from "./block-preview";

test("url blocks key their picture by URL, html blocks by block id, others have none", () => {
  expect(previewKey({ id: 1, type: "url", url: "https://example.com" })).toBe(
    "https://example.com",
  );
  expect(previewKey({ id: 1, type: "url", url: null })).toBeNull();
  expect(previewKey({ id: 9, type: "html", url: null })).toBe("html-block:9");
  expect(previewKey({ id: 9, type: "text" })).toBeNull();
  expect(previewKey({ id: 9, type: "tweet", url: "https://x.com/a/status/1" })).toBeNull();
  expect(
    previewKeys([
      { id: 1, type: "url", url: "https://a.test" },
      { id: 2, type: "image" },
      { id: 3, type: "html" },
    ]),
  ).toEqual(["https://a.test", htmlPreviewKey(3)]);
});

test("the full page path is recognised under a handle and under a share link", () => {
  expect(artifactPath("/paris/4", 12)).toBe("/paris/4/12/full");
  expect(artifactPath("/s/tok/", 12)).toBe("/s/tok/12/full");
  expect(isArtifactPath("/paris/4/12/full")).toBe(true);
  expect(isArtifactPath("/s/abc_DEF-1/12/full")).toBe(true);
  expect(isArtifactPath("/paris/4/12")).toBe(false);
  expect(isArtifactPath("/paris/4/canvas")).toBe(false);
  expect(isArtifactPath("/paris/4/12/full/x")).toBe(false);
  expect(isArtifactPath(null)).toBe(false);
});
