import "server-only";

import { inArray } from "drizzle-orm";

import { getSessionUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { column } from "@/lib/db/schema";
import { canReadChannel, getChannel, resolveChannelViewer } from "./channel";
import { htmlBlockSrc } from "./html-block";
import { resolveShareToken, shareCoversBlock } from "./share-link";

// Who may see an html block's live frame and its card picture, asked from the
// client: the signed-in viewer by their own access, or a share-link holder by
// the link. A url block's screenshot is a public per-URL cache that anyone may
// read, but an html block's picture shows content its author may have kept
// private, so these keys are checked one block at a time.

const HTML_KEY_RE = /^html-block:(\d{1,15})$/;

async function readableBlockIds(ids: number[], shareToken?: string | null): Promise<Set<number>> {
  const readable = new Set<number>();
  if (ids.length === 0) return readable;
  const rows = await db
    .select({ id: column.id, channel_id: column.channel_id, type: column.type })
    .from(column)
    .where(inArray(column.id, ids));
  // A share page reads through its link alone, and a dead link reads nothing.
  const share = shareToken ? await resolveShareToken(shareToken) : null;
  if (shareToken && !share) return readable;
  const user = share ? null : await getSessionUser();
  const channelReadable = new Map<number, boolean>();
  for (const row of rows) {
    if (row.type !== "html") continue;
    if (share) {
      if (shareCoversBlock(share, row)) readable.add(row.id);
      continue;
    }
    let ok = channelReadable.get(row.channel_id);
    if (ok === undefined) {
      const ch = await getChannel(row.channel_id);
      ok = !!ch && canReadChannel(ch, await resolveChannelViewer(ch, user?.id ?? null));
      channelReadable.set(row.channel_id, ok);
    }
    if (ok) readable.add(row.id);
  }
  return readable;
}

// The screenshot keys in `keys` this viewer may look up: every url key, and the
// html keys of blocks they can read. The rest are dropped, which reads to the
// caller exactly like a block with no picture yet.
export async function readablePreviewKeys(
  keys: string[],
  shareToken?: string | null,
): Promise<string[]> {
  const htmlIds = new Map<string, number>();
  for (const key of keys) {
    const match = HTML_KEY_RE.exec(key);
    if (match) htmlIds.set(key, Number(match[1]));
  }
  if (htmlIds.size === 0) return keys;
  const readable = await readableBlockIds([...new Set(htmlIds.values())], shareToken);
  return keys.filter((key) => {
    const id = htmlIds.get(key);
    return id === undefined || readable.has(id);
  });
}

// A freshly signed /api/html URL for one block, or null when the viewer can't
// read it. Minted on demand, so a modal opened hours after the board loaded
// still gets a URL inside its expiry.
export async function htmlBlockFrameSrc(
  blockId: number,
  shareToken?: string | null,
): Promise<string | null> {
  if (!Number.isSafeInteger(blockId) || blockId <= 0) return null;
  const readable = await readableBlockIds([blockId], shareToken);
  return readable.has(blockId) ? htmlBlockSrc(blockId) : null;
}
