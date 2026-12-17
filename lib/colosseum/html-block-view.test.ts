import { beforeAll, expect, test } from "bun:test";

import { htmlPreviewKey } from "@/lib/block-preview";
import { seed, USERS } from "@/scripts/seed";
import { createChannel } from "./channel";
import {
  copyColumnInto,
  deleteColumn,
  getChannelColumns,
  getColumn,
  uploadHtmlColumn,
} from "./column";
import { verifyHtmlBlockToken } from "./html-block";
import { htmlBlockFrameSrc, readablePreviewKeys } from "./html-block-view";
import { getScreenshot, upsertScreenshot } from "./screenshot-data";
import { createShareLink } from "./share-link";

process.env.AUTH_SECRET ??= "html-block-test-secret";

const SOURCE = "<!doctype html><html><body><h1>Clock</h1></body></html>";

beforeAll(async () => {
  await seed();
});

async function htmlBlockIn(access: "public" | "private") {
  const ch = await createChannel({
    title: `HTML view ${access}`,
    access,
    owned_by: USERS.alice.ownerId,
  });
  const block = await uploadHtmlColumn({
    created_by: USERS.alice.id,
    channel_id: ch.id,
    html: SOURCE,
    title: "Clock",
  });
  return { ch, block };
}

test("viewer reads leave an html block's source out; source reads keep it", async () => {
  const { ch, block } = await htmlBlockIn("public");
  expect(block.text).toBeUndefined();
  expect((await getColumn(block.id))?.text).toBeUndefined();
  const board = await getChannelColumns(ch.id);
  expect(board.find((c) => c.id === block.id)?.text).toBeUndefined();
  expect((await getColumn(block.id, { html: false }))?.text).toBe(SOURCE);
});

test("copying an html block copies its source, though the viewer read left it out", async () => {
  const { block } = await htmlBlockIn("public");
  const target = await createChannel({
    title: "HTML copy target",
    access: "public",
    owned_by: USERS.alice.ownerId,
  });
  const source = (await getColumn(block.id))!;
  const copy = await copyColumnInto({
    source,
    channel_id: target.id,
    created_by: USERS.alice.id,
    targetPrivate: false,
  });
  expect((await getColumn(copy.id, { html: false }))?.text).toBe(SOURCE);
});

test("a share link reads the html pictures and frames it covers, and no others", async () => {
  const shared = await htmlBlockIn("private");
  const other = await htmlBlockIn("private");
  const { token } = await createShareLink({
    channelId: shared.ch.id,
    expiresAt: null,
    createdBy: USERS.alice.id,
  });

  const keys = [
    "https://example.com",
    htmlPreviewKey(shared.block.id),
    htmlPreviewKey(other.block.id),
    htmlPreviewKey(999_999_999),
  ];
  expect(await readablePreviewKeys(keys, token)).toEqual([
    "https://example.com",
    htmlPreviewKey(shared.block.id),
  ]);
  // Url keys alone need no lookup and no viewer.
  expect(await readablePreviewKeys(["https://example.com"])).toEqual(["https://example.com"]);

  const src = await htmlBlockFrameSrc(shared.block.id, token);
  expect(src).not.toBeNull();
  const t = new URL(src!, "http://localhost").searchParams.get("t");
  expect(verifyHtmlBlockToken(shared.block.id, t)).toBe(true);
  expect(await htmlBlockFrameSrc(other.block.id, token)).toBeNull();
  expect(await htmlBlockFrameSrc(shared.block.id, "not-a-token")).toBeNull();
});

test("a block link covers only its own block", async () => {
  const { ch, block } = await htmlBlockIn("private");
  const sibling = await uploadHtmlColumn({
    created_by: USERS.alice.id,
    channel_id: ch.id,
    html: SOURCE,
  });
  const { token } = await createShareLink({
    channelId: ch.id,
    blockId: block.id,
    expiresAt: null,
    createdBy: USERS.alice.id,
  });
  expect(
    await readablePreviewKeys([htmlPreviewKey(block.id), htmlPreviewKey(sibling.id)], token),
  ).toEqual([htmlPreviewKey(block.id)]);
});

test("deleting an html block drops its picture", async () => {
  const { block } = await htmlBlockIn("public");
  const key = htmlPreviewKey(block.id);
  await upsertScreenshot({ url: key, image_url: null, title: "", description: "" });
  expect(await getScreenshot(key)).not.toBeNull();
  await deleteColumn(block.id);
  expect(await getScreenshot(key)).toBeNull();
});
