import { afterAll, beforeAll, expect, test } from "bun:test";

import { seed, USERS } from "@/scripts/seed";
import { getColumnQuota, setUserLimits } from "./admin";
import { pasteBlocksFor } from "./canvas-paste";
import { createChannel, type ChannelAccess } from "./channel";
import { getChannelColumns, getColumn, uploadTextColumn } from "./column";

beforeAll(async () => {
  await seed();
});

afterAll(async () => {
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
});

let seq = 0;
async function channelOf(user: "alice" | "bob", access: ChannelAccess) {
  return createChannel({ title: `Paste ${++seq}`, access, owned_by: USERS[user].ownerId });
}

async function blockIn(channelId: number, text: string) {
  return uploadTextColumn({ created_by: USERS.bob.id, channel_id: channelId, text });
}

test("a readable block is copied into a channel the caller can add to", async () => {
  const source = await channelOf("bob", "public");
  const block = await blockIn(source.id, "readable");
  const target = await channelOf("alice", "public");

  const { copies, error } = await pasteBlocksFor(USERS.alice.id, target.id, [block.id]);

  expect(error).toBeNull();
  expect(copies).toHaveLength(1);
  expect(copies[0]!.from).toBe(block.id);
  const copy = copies[0]!.column;
  expect(copy.id).not.toBe(block.id);
  expect(copy).toMatchObject({ type: "text", text: "readable", channel_id: target.id });
  expect(copy.created_by).toBe(USERS.alice.id);
  // The original stays where it was.
  expect((await getColumn(block.id))!.channel_id).toBe(source.id);
  expect((await getChannelColumns(target.id)).map((c) => c.id)).toEqual([copy.id]);
});

test("a block in a channel the caller can't read is left out", async () => {
  const hidden = await channelOf("bob", "private");
  const block = await blockIn(hidden.id, "secret");
  const target = await channelOf("alice", "public");

  const { copies, error } = await pasteBlocksFor(USERS.alice.id, target.id, [block.id]);

  expect(copies).toEqual([]);
  expect(error).toBeNull();
  expect(await getChannelColumns(target.id)).toEqual([]);
});

test("a target the caller can't add to is refused", async () => {
  const source = await channelOf("alice", "public");
  const block = await blockIn(source.id, "anything");
  const theirs = await channelOf("alice", "public");
  const hidden = await channelOf("alice", "private");

  await expect(pasteBlocksFor(USERS.bob.id, theirs.id, [block.id])).rejects.toThrow(
    "You do not have permission to add to this channel.",
  );
  await expect(pasteBlocksFor(USERS.bob.id, hidden.id, [block.id])).rejects.toThrow("Not found.");
  await expect(pasteBlocksFor(null, theirs.id, [block.id])).rejects.toThrow("Not authenticated.");
  await expect(pasteBlocksFor(USERS.bob.id, 99999999, [block.id])).rejects.toThrow("Not found.");
  expect(await getChannelColumns(theirs.id)).toEqual([]);
});

test("an open channel takes a paste from anyone signed in", async () => {
  const source = await channelOf("bob", "public");
  const block = await blockIn(source.id, "into the open");
  const open = await channelOf("alice", "open");

  const { copies } = await pasteBlocksFor(USERS.bob.id, open.id, [block.id]);
  expect(copies.map((c) => c.column.channel_id)).toEqual([open.id]);
});

test("a mixed clipboard copies the readable blocks, in order", async () => {
  const readable = await channelOf("bob", "public");
  const hidden = await channelOf("bob", "private");
  const first = await blockIn(readable.id, "first");
  const secret = await blockIn(hidden.id, "secret");
  const second = await blockIn(readable.id, "second");
  const target = await channelOf("alice", "public");

  const { copies } = await pasteBlocksFor(USERS.alice.id, target.id, [
    second.id,
    secret.id,
    99999999,
    -1,
    first.id,
  ]);

  expect(copies.map((c) => c.from)).toEqual([second.id, first.id]);
  expect(copies.map((c) => c.column.text)).toEqual(["second", "first"]);
});

test("pasting the same blocks twice makes two copies", async () => {
  const source = await channelOf("bob", "public");
  const block = await blockIn(source.id, "twice");
  const target = await channelOf("alice", "public");

  const a = await pasteBlocksFor(USERS.alice.id, target.id, [block.id]);
  const b = await pasteBlocksFor(USERS.alice.id, target.id, [block.id]);

  expect(a.copies[0]!.column.id).not.toBe(b.copies[0]!.column.id);
  expect(await getChannelColumns(target.id)).toHaveLength(2);
});

test("the block quota stops the copy part way and says so", async () => {
  const source = await channelOf("alice", "public");
  const blocks = [
    await blockIn(source.id, "one"),
    await blockIn(source.id, "two"),
    await blockIn(source.id, "three"),
  ];
  const target = await channelOf("bob", "public");
  const { used } = await getColumnQuota(USERS.bob.id);
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: used + 1 });

  const { copies, error } = await pasteBlocksFor(
    USERS.bob.id,
    target.id,
    blocks.map((b) => b.id),
  );

  expect(copies.map((c) => c.column.text)).toEqual(["one"]);
  expect(error).toBe(`You've reached your limit of ${used + 1} columns.`);
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
});
