import "server-only";

// Blocks pasted onto a canvas from another channel's canvas. The clipboard
// names the blocks by column id; each one the caller can read becomes a new
// block in the target channel, made the same way as the block modal's "Copy to
// another channel" (copyColumnInto). The clipboard's own claims (which channel
// it came from) count for nothing here: every id is looked up and checked.
//
// Takes the acting user's id, already resolved from the session by the server
// action, like canvas-version.ts.

import { inArray } from "drizzle-orm";

import { db } from "@/lib/db";
import { column } from "@/lib/db/schema";
import { getColumnQuota } from "./admin";
import { canContributeChannel, canReadChannel, getChannel, resolveChannelViewer } from "./channel";
import { copyColumnInto, toColumn, type Column } from "./column";

// More blocks than one paste should copy. Each copy is its own insert, and the
// canvas places what comes back in one go.
export const MAX_PASTED_BLOCKS = 200;

export type PastedBlocks = {
  // Each copy with the column id it was made from, in the order asked for.
  copies: { from: number; column: Column }[];
  // Set when the block quota stopped the copy part way through. Blocks the
  // caller can't read are left out without one.
  error: string | null;
};

// Copy the readable blocks among `columnIds` into `channelId`. Throws when the
// caller can't add to the target: "Not found." for a channel they can't read,
// a permission error for one they can read but not add to.
export async function pasteBlocksFor(
  userId: string | null,
  channelId: number,
  columnIds: readonly number[],
): Promise<PastedBlocks> {
  if (!userId) throw new Error("Not authenticated.");
  const target = await getChannel(channelId);
  if (!target) throw new Error("Not found.");
  const viewer = await resolveChannelViewer(target, userId);
  if (!canReadChannel(target, viewer)) throw new Error("Not found.");
  if (!canContributeChannel(target, viewer)) {
    throw new Error("You do not have permission to add to this channel.");
  }

  const ids = [...new Set(columnIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (ids.length > MAX_PASTED_BLOCKS) {
    throw new Error(`Paste up to ${MAX_PASTED_BLOCKS} blocks at a time.`);
  }
  if (ids.length === 0) return { copies: [], error: null };

  const rows = await db.select().from(column).where(inArray(column.id, ids));
  const byId = new Map(rows.map((r) => [r.id, toColumn(r)]));

  // Read access per source channel, looked up once each.
  const readable = new Map<number, boolean>();
  for (const source of byId.values()) {
    if (readable.has(source.channel_id)) continue;
    const ch = await getChannel(source.channel_id);
    readable.set(
      source.channel_id,
      !!ch && canReadChannel(ch, await resolveChannelViewer(ch, userId)),
    );
  }
  const sources = ids
    .map((id) => byId.get(id))
    .filter((c): c is Column => !!c && readable.get(c.channel_id) === true);

  // The quota as assertColumnQuota reads it, counted down as copies land.
  const { limit, used } = await getColumnQuota(userId);
  let room = limit === null ? Infinity : limit - used;

  const copies: PastedBlocks["copies"] = [];
  let error: string | null = null;
  for (const source of sources) {
    if (room <= 0) {
      error =
        limit === 0
          ? "Adding columns is disabled for your account."
          : `You've reached your limit of ${limit} columns.`;
      break;
    }
    const copy = await copyColumnInto({
      source,
      channel_id: channelId,
      created_by: userId,
      targetPrivate: target.private,
    });
    copies.push({ from: source.id, column: copy });
    room--;
  }
  return { copies, error };
}
