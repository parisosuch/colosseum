import "server-only";

import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "@/lib/db";
import { channel, column, owner, savedBlock } from "@/lib/db/schema";

import { isVisibleSql } from "./channel";
import { toColumn, withLinkedChannels, type Column } from "./column";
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
  // Hand the last item's cursor back as `before` for the next page.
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
// rounded cursor skips rows saved inside the boundary millisecond. Same reason
// and same format as the activity feed's cursor.
const preciseAt = sql<string>`to_char(${savedBlock.created_at} at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

// `savedAt|columnId`. Order is (created_at DESC, column_id DESC); the id breaks
// ties between saves that share an instant.
function encodeCursor(savedAt: string, columnId: number): string {
  return `${savedAt}|${columnId}`;
}

function afterCursor(before: string | undefined): SQL | undefined {
  if (!before) return undefined;
  const [at, idText] = before.split("|");
  const id = Number(idText);
  if (!at || !Number.isInteger(id)) return undefined;
  return sql`(${savedBlock.created_at} < ${at}::timestamptz or (${savedBlock.created_at} = ${at}::timestamptz and ${savedBlock.column_id} < ${id}))`;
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

// One page of the viewer's saved blocks, newest save first, leaving out any the
// viewer can't read any more. `hasMore` comes from reading one row past the
// page, so the last page doesn't need an empty fetch to find out it was last.
export async function listSavedBlocks(
  viewer: ViewerScope,
  before?: string,
  limit = SAVED_PAGE,
): Promise<{ items: SavedItem[]; nextCursor: string | null; hasMore: boolean }> {
  if (!viewer.userId) return { items: [], nextCursor: null, hasMore: false };
  const creator = alias(owner, "creator_owner");
  const channelOwner = alias(owner, "channel_owner");
  const rows = await db
    .select({
      col: column,
      savedAt: preciseAt,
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
    .where(and(eq(savedBlock.user_id, viewer.userId), isVisibleSql(viewer), afterCursor(before)))
    .orderBy(desc(savedBlock.created_at), desc(savedBlock.column_id))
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

  const items = page.map((r, i) => ({
    savedAt: r.savedAt,
    cursor: encodeCursor(r.savedAt, r.col.id),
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
