import { redirect } from "next/navigation";

import { getSessionUser } from "@/lib/auth";
import { getUserProfile } from "@/lib/colosseum/user";
import { viewerScope } from "@/lib/colosseum/viewer";
import { listSavedBlocks } from "@/lib/colosseum/saved";
import { parseSavedQuery } from "@/lib/saved-query";
import SavedView from "@/components/saved-view";

// The signed-in user's saved blocks. Private: there is no way to view someone
// else's, so the page reads only the session's own. Search, type and sort come
// from the URL, so a reload or a shared link lands on the same list.
export default async function SavedPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/auth/login");
  const profile = await getUserProfile(user.id);
  if (!profile) redirect("/auth/onboarding");

  const query = parseSavedQuery(await searchParams);
  const { items, nextCursor, hasMore } = await listSavedBlocks(await viewerScope(user.id), {
    query,
  });
  return (
    <SavedView
      items={items}
      cursor={nextCursor}
      hasMore={hasMore}
      viewerId={user.id}
      query={query}
    />
  );
}
