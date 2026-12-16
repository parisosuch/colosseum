import "server-only";

import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import { db } from "@/lib/db";
import { channel, column, owner, savedBlock } from "@/lib/db/schema";

import { isVisibleSql } from "./channel";
import { DEFAULT_SAVED_QUERY, type SavedQuery, type SavedSort } from "@/lib/saved-query";
import { columnMatchFilters, toColumn, withLinkedChannels, type Column } from "./column";
import { getScreenshotsForUrls, type ColumnScreenshot } from "./screenshot-data";
import type { ViewerScope } from "./viewer";

// Saved blocks: a private list of blocks a user wants to come back to. A save is
// a (user, block) pair and nothing else, so it says nothing about whether the
// user can still read the block. Every read joins through the block's channel
// and applies the same visibility rule the channel pages use, which is what
// keeps a block hidden once its channel goes private or the user loses their
// membership, without anything having to delete the save.

export const SAVED_PAGE = 24;

export type SavedItem = {
  // When the user saved it, at microsecond precision (see `preciseAt`).
  savedAt: string;
  // Hand the last item's cursor back as `before` for the next page, with the
  // same query.
  cursor: string;
  column: Column;
  channelTitle: string;
  // The channel owner's handle: block links are /{channelHandle}/{channelId}.
  channelHandle: string;
  // Who added the block, for the card's attribution line.
  creatorHandle: string;
  creatorAvatarUrl?: string;
  screenshot?: ColumnScreenshot;
};

// Text, not a Date: drizzle's timestamp mapping rounds to milliseconds, and a
// rounded cursor skips rows inside the boundary millisecond. Same reason and
// same format as the activity feed's cursor.
const preciseAt = (col: AnyPgColumn) =>
  sql<string>`to_char(${col} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// Where the next page starts, for one sort: the sort it was issued under, the
// last row's sort key (a timestamp as text, or a title, which may be null) and
// its block id, which breaks ties. JSON in base64url, since a title can hold
// any character. A cursor from a different sort, or one that doesn't parse,
// reads as the end of the list rather than as page one, so a stale load-more
// can't append rows that are already on screen.
type SavedCursor = { s: SavedSort; k: string | null; id: number };

function encodeCursor(cursor: SavedCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(before: string, sort: SavedSort): SavedCursor | null {
  try {
    const c = JSON.parse(Buffer.from(before, "base64url").toString());
    if (c?.s !== sort || !Number.isInteger(c.id)) return null;
    if (c.k !== null && typeof c.k !== "string") return null;
    return c as SavedCursor;
  } catch {
    return null;
  }
}

// ORDER BY for each sort, with the block id as the tiebreak so the order is
// total, and the "strictly after this cursor" predicate that matches it. Title
// A-Z orders untitled blocks last, like the channel board.
function sortSql(sort: SavedSort): { order: SQL[]; after: (c: SavedCursor) => SQL } {
  const time = (col: AnyPgColumn, idCol: AnyPgColumn, dir: "asc" | "desc") => ({
    order: dir === "desc" ? [desc(col), desc(idCol)] : [asc(col), asc(idCol)],
    after: (c: SavedCursor) =>
      dir === "desc"
        ? sql`(${col} < ${c.k}::timestamptz or (${col} = ${c.k}::timestamptz and ${idCol} < ${c.id}))`
        : sql`(${col} > ${c.k}::timestamptz or (${col} = ${c.k}::timestamptz and ${idCol} > ${c.id}))`,
  });
  switch (sort) {
    case "saved_oldest":
      return time(savedBlock.created_at, savedBlock.column_id, "asc");
    case "added_newest":
      return time(column.created_at, column.id, "desc");
    case "added_oldest":
      return time(column.created_at, column.id, "asc");
    case "title_az":
      return {
        order: [sql`${column.title} asc nulls last`, asc(column.id)],
        after: (c) =>
          c.k === null
            ? sql`(${column.title} is null and ${column.id} > ${c.id})`
            : sql`(${column.title} is null or ${column.title} > ${c.k} or (${column.title} = ${c.k} and ${column.id} > ${c.id}))`,
      };
    default:
      return time(savedBlock.created_at, savedBlock.column_id, "desc");
  }
}

// Is this block one `viewer` can read right now? The block's own channel decides.
async function canReadBlock(viewer: ViewerScope, columnId: number): Promise<boolean> {
  const rows = await db
    .select({ id: column.id })
    .from(column)
    .innerJoin(channel, eq(channel.id, column.channel_id))
    .where(and(eq(column.id, columnId), isVisibleSql(viewer)))
    .limit(1);
  return rows.length > 0;
}

// Save a block for the viewer. Returns false, and saves nothing, when the block
// doesn't exist or the viewer can't read it, so the result never says which.
// Saving twice keeps the first save and its time.
export async function saveBlock(viewer: ViewerScope, columnId: number): Promise<boolean> {
  if (!viewer.userId || !(await canReadBlock(viewer, columnId))) return false;
  await db
    .insert(savedBlock)
    .values({ user_id: viewer.userId, column_id: columnId })
    .onConflictDoNothing();
  return true;
}

// Remove a save. A no-op when there was none.
export async function unsaveBlock(userId: string, columnId: number): Promise<void> {
  await db
    .delete(savedBlock)
    .where(and(eq(savedBlock.user_id, userId), eq(savedBlock.column_id, columnId)));
}

// Has the viewer saved this block? False for a block they can no longer read,
// matching what the Saved page shows.
export async function isBlockSaved(viewer: ViewerScope, columnId: number): Promise<boolean> {
  if (!viewer.userId) return false;
  const rows = await db
    .select({ id: savedBlock.column_id })
    .from(savedBlock)
    .innerJoin(column, eq(column.id, savedBlock.column_id))
    .innerJoin(channel, eq(channel.id, column.channel_id))
    .where(
      and(
        eq(savedBlock.user_id, viewer.userId),
        eq(savedBlock.column_id, columnId),
        isVisibleSql(viewer),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// One page of the viewer's saved blocks under `query` (search, type filter,
// sort), leaving out any the viewer can't read any more. Everything happens in
// this one query, so paging stays correct under any combination. `hasMore`
// comes from reading one row past the page.
export async function listSavedBlocks(
  viewer: ViewerScope,
  {
    query = {},
    before,
    limit = SAVED_PAGE,
  }: { query?: Partial<SavedQuery>; before?: string; limit?: number } = {},
): Promise<{ items: SavedItem[]; nextCursor: string | null; hasMore: boolean }> {
  const empty = { items: [], nextCursor: null, hasMore: false };
  if (!viewer.userId) return empty;
  const { q = "", type = "all", sort = DEFAULT_SAVED_QUERY.sort } = query;
  const { order, after } = sortSql(sort);
  let afterCursor: SQL | undefined;
  if (before) {
    const cursor = decodeCursor(before, sort);
    if (!cursor) return empty;
    afterCursor = after(cursor);
  }

  const creator = alias(owner, "creator_owner");
  const channelOwner = alias(owner, "channel_owner");
  const rows = await db
    .select({
      col: column,
      savedAt: preciseAt(savedBlock.created_at),
      addedAt: preciseAt(column.created_at),
      channelTitle: channel.title,
      channelHandle: channelOwner.handle,
      creatorHandle: creator.handle,
      creatorAvatar: creator.avatar_url,
    })
    .from(savedBlock)
    .innerJoin(column, eq(column.id, savedBlock.column_id))
    .innerJoin(channel, eq(channel.id, column.channel_id))
    .innerJoin(channelOwner, eq(channelOwner.id, channel.owned_by))
    .innerJoin(creator, eq(creator.user_id, column.created_by))
    .where(
      and(
        eq(savedBlock.user_id, viewer.userId),
        isVisibleSql(viewer),
        ...columnMatchFilters({ search: q, type }),
        afterCursor,
      ),
    )
    .orderBy(...order)
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const urls = page.filter((r) => r.col.type === "url" && r.col.url).map((r) => r.col.url!);
  const [columns, shots] = await Promise.all([
    withLinkedChannels(
      page.map((r) => ({ ...toColumn(r.col), created_by_handle: r.creatorHandle })),
      viewer,
    ),
    urls.length
      ? getScreenshotsForUrls(urls)
      : Promise.resolve(new Map<string, ColumnScreenshot>()),
  ]);

  const keyOf = (r: (typeof page)[number]): string | null =>
    sort === "title_az"
      ? r.col.title
      : sort === "added_newest" || sort === "added_oldest"
        ? r.addedAt
        : r.savedAt;
  const items = page.map((r, i) => ({
    savedAt: r.savedAt,
    cursor: encodeCursor({ s: sort, k: keyOf(r), id: r.col.id }),
    column: columns[i],
    channelTitle: r.channelTitle,
    channelHandle: r.channelHandle,
    creatorHandle: r.creatorHandle,
    creatorAvatarUrl: r.creatorAvatar ?? undefined,
    screenshot: r.col.type === "url" && r.col.url ? shots.get(r.col.url) : undefined,
  }));
  return {
    items,
    nextCursor: hasMore ? items[items.length - 1].cursor : null,
    hasMore,
  };
}
