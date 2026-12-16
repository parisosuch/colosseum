"use server";

import type { ReactNode } from "react";

import {
  feedFilter,
  getActivityPage,
  groupActivity,
  type FeedScope,
} from "@/lib/colosseum/activity";
import { viewerScope } from "@/lib/colosseum/channel";
import { getSessionUser } from "@/lib/auth";
import { ActivityRow, activityKey } from "@/components/explore-view";

// Load-more for the Explore feed and a profile's Timeline: fetches the next page
// (older than `before`) and returns it already rendered as server components, so
// URL screenshots and other server-only previews render exactly like the initial
// page. Visibility is re-derived from the session, so `scope` only narrows what
// this viewer could already see.
export async function loadMoreActivity(
  before: string,
  scope: FeedScope,
): Promise<{ rows: ReactNode; nextCursor: string | null; hasMore: boolean }> {
  const user = await getSessionUser();
  const viewerId = user?.id ?? null;
  const viewer = await viewerScope(viewerId);
  const { items, nextCursor, hasMore } = await getActivityPage(
    viewer,
    before,
    feedFilter(scope, viewer),
  );
  return {
    rows: groupActivity(items).map((group) => (
      <ActivityRow key={activityKey(group[0])} group={group} viewerId={viewerId} />
    )),
    nextCursor,
    hasMore,
  };
}
