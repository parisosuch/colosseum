"use server";

import type { ReactNode } from "react";

import { getSessionUser } from "@/lib/auth";
import { viewerScope } from "@/lib/colosseum/viewer";
import { listSavedBlocks } from "@/lib/colosseum/saved";
import { parseSavedQuery, type SavedQuery } from "@/lib/saved-query";
import { SavedRow } from "@/components/saved-view";

// Load-more for the Saved page: the page after `before` under the same search,
// type and sort, rendered on the server like the first page. Whose saves comes
// from the session, never from the client, and the query is re-parsed here so
// an edited argument falls back to defaults like an edited URL does.
export async function loadMoreSaved(
  before: string,
  query: SavedQuery,
): Promise<{ rows: ReactNode; nextCursor: string | null; hasMore: boolean }> {
  const user = await getSessionUser();
  if (!user) return { rows: null, nextCursor: null, hasMore: false };
  const { items, nextCursor, hasMore } = await listSavedBlocks(await viewerScope(user.id), {
    query: parseSavedQuery({ q: query?.q, type: query?.type, sort: query?.sort }),
    before,
  });
  return {
    rows: items.map((item) => <SavedRow key={item.column.id} item={item} viewerId={user.id} />),
    nextCursor,
    hasMore,
  };
}
