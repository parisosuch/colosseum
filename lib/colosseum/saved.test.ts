import { beforeAll, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { db } from "@/lib/db";
import { column, savedBlock } from "@/lib/db/schema";
import type { SavedQuery, SavedSort } from "@/lib/saved-query";
import { seed, USERS } from "@/scripts/seed";
import { createChannel, updateChannel, viewerScope, type ViewerScope } from "./channel";
import { deleteColumn, uploadTextColumn } from "./column";
import { addChannelMemberByHandle, removeChannelMember } from "./member";
import { isBlockSaved, listSavedBlocks, saveBlock, unsaveBlock } from "./saved";

let alice: ViewerScope;
let bob: ViewerScope;

beforeAll(async () => {
  await seed();
  [alice, bob] = await Promise.all([viewerScope(USERS.alice.id), viewerScope(USERS.bob.id)]);
});

// A fresh channel owned by alice with one text block in it. Each test makes its
// own so saves from one never show up in another's listing assertions.
async function aliceBlock(access: "public" | "open" | "private" = "public", text = "Saved thing") {
  const ch = await createChannel({ title: "Saves", access, owned_by: USERS.alice.ownerId });
  const block = await uploadTextColumn({ created_by: USERS.alice.id, channel_id: ch.id, text });
  return { ch, block };
}

async function clearSaves(userId: string) {
  await db.delete(savedBlock).where(eq(savedBlock.user_id, userId));
}

const savedIds = async (viewer: ViewerScope) =>
  (await listSavedBlocks(viewer)).items.map((i) => i.column.id);

test("save, then unsave", async () => {
  await clearSaves(USERS.bob.id);
  const { block } = await aliceBlock();

  expect(await isBlockSaved(bob, block.id)).toBe(false);
  expect(await saveBlock(bob, block.id)).toBe(true);
  expect(await isBlockSaved(bob, block.id)).toBe(true);
  expect(await savedIds(bob)).toEqual([block.id]);

  await unsaveBlock(USERS.bob.id, block.id);
  expect(await isBlockSaved(bob, block.id)).toBe(false);
  expect(await savedIds(bob)).toEqual([]);
});

test("saves are private to the user who made them", async () => {
  await clearSaves(USERS.alice.id);
  await clearSaves(USERS.bob.id);
  const { block } = await aliceBlock();
  await saveBlock(bob, block.id);

  expect(await isBlockSaved(alice, block.id)).toBe(false);
  expect(await savedIds(alice)).toEqual([]);
});

test("saving twice keeps one row and the first save's time", async () => {
  await clearSaves(USERS.bob.id);
  const { block } = await aliceBlock();
  await saveBlock(bob, block.id);
  const [first] = (await listSavedBlocks(bob)).items;

  expect(await saveBlock(bob, block.id)).toBe(true);
  const rows = await db
    .select()
    .from(savedBlock)
    .where(and(eq(savedBlock.user_id, USERS.bob.id), eq(savedBlock.column_id, block.id)));
  expect(rows).toHaveLength(1);
  expect((await listSavedBlocks(bob)).items[0].savedAt).toBe(first.savedAt);
});

test("unsaving a block that was never saved is a no-op", async () => {
  const { block } = await aliceBlock();
  await unsaveBlock(USERS.bob.id, block.id);
  expect(await isBlockSaved(bob, block.id)).toBe(false);
});

test("lists newest save first, regardless of when the blocks were made", async () => {
  await clearSaves(USERS.bob.id);
  const a = await aliceBlock("public", "first made");
  const b = await aliceBlock("public", "second made");
  const c = await aliceBlock("public", "third made");
  // Saved in a different order than they were created.
  await saveBlock(bob, b.block.id);
  await saveBlock(bob, c.block.id);
  await saveBlock(bob, a.block.id);

  expect(await savedIds(bob)).toEqual([a.block.id, c.block.id, b.block.id]);
});

test("the listing carries what a card needs", async () => {
  await clearSaves(USERS.bob.id);
  const { ch, block } = await aliceBlock("public", "Card text");
  await saveBlock(bob, block.id);
  const [item] = (await listSavedBlocks(bob)).items;

  expect(item.column.text).toBe("Card text");
  expect(item.column.channel_id).toBe(ch.id);
  expect(item.column.created_by_handle).toBe(USERS.alice.handle);
  expect(item.channelTitle).toBe("Saves");
  expect(item.channelHandle).toBe(USERS.alice.handle);
  expect(item.creatorHandle).toBe(USERS.alice.handle);
});

test("pages through every save exactly once, with hasMore false on the last page", async () => {
  await clearSaves(USERS.bob.id);
  const blocks = [];
  for (let i = 0; i < 5; i++) blocks.push((await aliceBlock("public", `page ${i}`)).block);
  for (const b of blocks) await saveBlock(bob, b.id);

  const seen: number[] = [];
  let before: string | undefined;
  const pages: boolean[] = [];
  for (let guard = 0; guard < 10; guard++) {
    const page = await listSavedBlocks(bob, { before, limit: 2 });
    seen.push(...page.items.map((i) => i.column.id));
    pages.push(page.hasMore);
    if (!page.hasMore) {
      expect(page.nextCursor).toBeNull();
      break;
    }
    before = page.nextCursor!;
  }

  expect(pages).toEqual([true, true, false]);
  expect(seen).toEqual(blocks.map((b) => b.id).reverse());
});

test("saves that share an instant still page without gaps or repeats", async () => {
  await clearSaves(USERS.bob.id);
  const blocks = [];
  for (let i = 0; i < 4; i++) blocks.push((await aliceBlock("public", `tie ${i}`)).block);
  const at = new Date("2026-01-01T00:00:00.000Z");
  await db
    .insert(savedBlock)
    .values(blocks.map((b) => ({ user_id: USERS.bob.id, column_id: b.id, created_at: at })));

  const first = await listSavedBlocks(bob, { limit: 2 });
  const second = await listSavedBlocks(bob, { before: first.nextCursor!, limit: 2 });
  const ids = [...first.items, ...second.items].map((i) => i.column.id);

  expect(second.hasMore).toBe(false);
  expect(ids).toEqual(blocks.map((b) => b.id).sort((x, y) => y - x));
});

test("a block the viewer can't read can't be saved", async () => {
  await clearSaves(USERS.bob.id);
  const { block } = await aliceBlock("private");

  expect(await saveBlock(bob, block.id)).toBe(false);
  expect(await savedIds(bob)).toEqual([]);
  // A block that doesn't exist reads the same as a hidden one.
  expect(await saveBlock(bob, 2_000_000_000)).toBe(false);
});

test("a save is hidden while its channel is private and back once it isn't", async () => {
  await clearSaves(USERS.bob.id);
  const { ch, block } = await aliceBlock("public");
  await saveBlock(bob, block.id);

  await updateChannel(ch.id, { title: ch.title, access: "private" });
  expect(await savedIds(bob)).toEqual([]);
  expect(await isBlockSaved(bob, block.id)).toBe(false);
  // The row is still there: hiding happens at read time, not by cleanup.
  expect(await db.select().from(savedBlock).where(eq(savedBlock.column_id, block.id))).toHaveLength(
    1,
  );

  await updateChannel(ch.id, { title: ch.title, access: "public" });
  expect(await savedIds(bob)).toEqual([block.id]);
});

test("a member's save disappears when they are removed from the private channel", async () => {
  await clearSaves(USERS.bob.id);
  const { ch, block } = await aliceBlock("private");
  await addChannelMemberByHandle(ch.id, USERS.bob.handle);
  expect(await saveBlock(bob, block.id)).toBe(true);
  expect(await savedIds(bob)).toEqual([block.id]);

  await removeChannelMember(ch.id, USERS.bob.id);
  expect(await savedIds(bob)).toEqual([]);
  expect(await isBlockSaved(bob, block.id)).toBe(false);
});

test("a deleted block drops out of the listing", async () => {
  await clearSaves(USERS.bob.id);
  const kept = await aliceBlock("public", "kept");
  const gone = await aliceBlock("public", "gone");
  await saveBlock(bob, kept.block.id);
  await saveBlock(bob, gone.block.id);

  await deleteColumn(gone.block.id);
  expect(await savedIds(bob)).toEqual([kept.block.id]);
});

test("signed out, nothing saves and nothing lists", async () => {
  const { block } = await aliceBlock();
  const signedOut = await viewerScope(null);
  expect(await saveBlock(signedOut, block.id)).toBe(false);
  expect(await isBlockSaved(signedOut, block.id)).toBe(false);
  expect((await listSavedBlocks(signedOut)).items).toEqual([]);
});

// ---------------------------------------------------------------------------
// Search, type filter and sort. One shared set of saves: five blocks of mixed
// types, made at known times, saved in an order that differs from both the
// creation order and the title order, so every sort is distinguishable.
// ---------------------------------------------------------------------------

type Fixture = { key: string; id: number };
let mixed: Record<string, Fixture>;

async function mixedSaves() {
  await clearSaves(USERS.bob.id);
  const ch = await createChannel({
    title: "Mixed",
    access: "public",
    owned_by: USERS.alice.ownerId,
  });
  const make = async (
    key: string,
    values: Partial<typeof column.$inferInsert> & { type: (typeof column.$inferInsert)["type"] },
    addedAt: string,
  ) => {
    const [row] = await db
      .insert(column)
      .values({
        ...values,
        created_by: USERS.alice.id,
        channel_id: ch.id,
        created_at: new Date(addedAt),
      })
      .returning({ id: column.id });
    return { key, id: row.id };
  };
  const blocks = [
    await make(
      "note",
      { type: "text", title: "Banana notes", text: "plain words" },
      "2026-01-03T00:00:00Z",
    ),
    await make(
      "link",
      { type: "url", title: "Cherry site", url: "https://zebra.example/page" },
      "2026-01-01T00:00:00Z",
    ),
    await make(
      "tube",
      { type: "youtube", title: "Apple video", url: "https://youtube.com/watch?v=x" },
      "2026-01-05T00:00:00Z",
    ),
    await make(
      "pic",
      { type: "image", description: "a zebra in the grass", image: "https://img.example/a.png" },
      "2026-01-02T00:00:00Z",
    ),
    await make(
      "doc",
      { type: "pdf", title: "Durian paper", text: "about zebras" },
      "2026-01-04T00:00:00Z",
    ),
  ];
  // Saved: doc, pic, note, tube, link (link newest).
  const savedOrder = ["doc", "pic", "note", "tube", "link"];
  for (const [i, key] of savedOrder.entries()) {
    const b = blocks.find((x) => x.key === key)!;
    await db.insert(savedBlock).values({
      user_id: USERS.bob.id,
      column_id: b.id,
      created_at: new Date(Date.UTC(2026, 5, 1, 0, 0, i)),
    });
  }
  mixed = Object.fromEntries(blocks.map((b) => [b.key, b]));
}

const keysFor = async (query: Partial<SavedQuery>) => {
  const byId = new Map(Object.values(mixed).map((b) => [b.id, b.key]));
  return (await listSavedBlocks(bob, { query })).items.map((i) => byId.get(i.column.id));
};

test("search matches title, text, description and source url, case-insensitively", async () => {
  await mixedSaves();
  expect(await keysFor({ q: "banana" })).toEqual(["note"]);
  expect(await keysFor({ q: "PLAIN WORDS" })).toEqual(["note"]);
  // url (link), description (pic) and text (doc) all mention zebra.
  expect(await keysFor({ q: "zebra" })).toEqual(["link", "pic", "doc"]);
  expect(await keysFor({ q: "nothing like this" })).toEqual([]);
  // LIKE wildcards are literal, as on the channel board.
  expect(await keysFor({ q: "%" })).toEqual([]);
});

test("each type filter keeps its group of types", async () => {
  await mixedSaves();
  expect(await keysFor({ type: "text" })).toEqual(["note"]);
  // Links cover every kind a pasted URL becomes, youtube included.
  expect(await keysFor({ type: "url" })).toEqual(["link", "tube"]);
  expect(await keysFor({ type: "image" })).toEqual(["pic"]);
  expect(await keysFor({ type: "pdf" })).toEqual(["doc"]);
  expect(await keysFor({ type: "video" })).toEqual([]);
  expect(await keysFor({ type: "channel" })).toEqual([]);
  expect(await keysFor({ type: "all" })).toHaveLength(5);
});

test("search and type filter combine", async () => {
  await mixedSaves();
  expect(await keysFor({ q: "zebra", type: "url" })).toEqual(["link"]);
});

test("each sort orders the list", async () => {
  await mixedSaves();
  const orders: Record<SavedSort, string[]> = {
    saved_newest: ["link", "tube", "note", "pic", "doc"],
    saved_oldest: ["doc", "pic", "note", "tube", "link"],
    added_newest: ["tube", "doc", "note", "pic", "link"],
    added_oldest: ["link", "pic", "note", "doc", "tube"],
    // Untitled (pic) last.
    title_az: ["tube", "note", "link", "doc", "pic"],
  };
  for (const [sort, expected] of Object.entries(orders)) {
    expect({ sort, keys: await keysFor({ sort: sort as SavedSort }) }).toEqual({
      sort,
      keys: expected,
    });
  }
});

test("every sort pages without repeats or gaps", async () => {
  await mixedSaves();
  for (const sort of ["saved_oldest", "added_newest", "added_oldest", "title_az"] as SavedSort[]) {
    const whole = (await listSavedBlocks(bob, { query: { sort } })).items.map((i) => i.column.id);
    const paged: number[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await listSavedBlocks(bob, { query: { sort }, before, limit: 2 });
      paged.push(...page.items.map((i) => i.column.id));
      if (!page.hasMore) break;
      before = page.nextCursor!;
    }
    expect({ sort, paged }).toEqual({ sort, paged: whole });
  }
});

test("titles that tie page by id under title A-Z", async () => {
  await clearSaves(USERS.bob.id);
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const { block } = await aliceBlock("public", `same ${i}`);
    await db.update(column).set({ title: "Same" }).where(eq(column.id, block.id));
    await saveBlock(bob, block.id);
    ids.push(block.id);
  }
  const paged: number[] = [];
  let before: string | undefined;
  for (let guard = 0; guard < 10; guard++) {
    const page = await listSavedBlocks(bob, { query: { sort: "title_az" }, before, limit: 2 });
    paged.push(...page.items.map((i) => i.column.id));
    if (!page.hasMore) break;
    before = page.nextCursor!;
  }
  expect(paged).toEqual([...ids].sort((a, b) => a - b));
});

test("a cursor from another sort ends the list instead of restarting it", async () => {
  await mixedSaves();
  const first = await listSavedBlocks(bob, { limit: 2 });
  const other = await listSavedBlocks(bob, {
    query: { sort: "title_az" },
    before: first.nextCursor!,
  });
  expect(other.items).toEqual([]);
  expect(other.hasMore).toBe(false);
  expect((await listSavedBlocks(bob, { before: "garbage" })).items).toEqual([]);
});

test("visibility still applies under search, filter and sort", async () => {
  await clearSaves(USERS.bob.id);
  const open = await aliceBlock("public", "zebra visible");
  const hidden = await aliceBlock("public", "zebra hidden");
  await saveBlock(bob, open.block.id);
  await saveBlock(bob, hidden.block.id);
  await updateChannel(hidden.ch.id, { title: hidden.ch.title, access: "private" });

  for (const sort of ["saved_newest", "added_oldest", "title_az"] as SavedSort[]) {
    const ids = (
      await listSavedBlocks(bob, { query: { q: "zebra", type: "text", sort } })
    ).items.map((i) => i.column.id);
    expect(ids).toEqual([open.block.id]);
  }
});
