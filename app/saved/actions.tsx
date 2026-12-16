"use server";

import type { ReactNode } from "react";

import { getSessionUser } from "@/lib/auth";
import { viewerScope } from "@/lib/colosseum/viewer";
import { listSavedBlocks } from "@/lib/colosseum/saved";
import { SavedRow } from "@/components/saved-view";

// Load-more for the Saved page: the next page of the caller's saves (older than
// `before`), rendered on the server like the first page. Whose saves comes from
// the session, never from the client.
export async function loadMoreSaved(
  before: string,
): Promise<{ rows: ReactNode; nextCursor: string | null; hasMore: boolean }> {
  const user = await getSessionUser();
  if (!user) return { rows: null, nextCursor: null, hasMore: false };
  const { items, nextCursor, hasMore } = await listSavedBlocks(await viewerScope(user.id), before);
  return {
    rows: items.map((item) => <SavedRow key={item.column.id} item={item} viewerId={user.id} />),
    nextCursor,
    hasMore,
  };
}
