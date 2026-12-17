import { redirect } from "next/navigation";

import { getSessionUser } from "@/lib/auth";
import { getUserProfile } from "@/lib/colosseum/user";
import { feedFilter, getActivityPage, type FeedScope } from "@/lib/colosseum/activity";
import { viewerScope } from "@/lib/colosseum/channel";
import ExploreView from "@/components/explore-view";

// Explore lives on its own route (not `/`) so it renders inside the normal app
// chrome — nav, mobile bottom bar — rather than the full-bleed hero layout that
// `/` uses for the signed-out landing.
export default async function ExplorePage({
  searchParams,
}: {
  searchParams: Promise<{ mine?: string | string[] }>;
}) {
  // Explore is public: signed-out visitors see the same feed. Signed-in users
  // who haven't onboarded still get routed to finish that first.
  const user = await getSessionUser();
  if (user) {
    const profile = await getUserProfile(user.id);
    if (!profile) redirect("/auth/onboarding");
  }

  // "Hide my posts" is a signed-in setting. Signed out, `?mine=hide` is ignored
  // rather than treated as an error, so a shared link still opens the feed.
  const hideMine = user !== null && (await searchParams).mine === "hide";
  const scope: FeedScope = { kind: "explore", hideMine };

  const viewer = await viewerScope(user?.id ?? null);
  const { items, nextCursor, hasMore } = await getActivityPage(
    viewer,
    undefined,
    feedFilter(scope, viewer),
  );
  return (
    <ExploreView
      activity={items}
      cursor={nextCursor}
      hasMore={hasMore}
      viewerId={user?.id ?? null}
      hideMine={hideMine}
    />
  );
}
