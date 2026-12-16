import { redirect } from "next/navigation";

import { getSessionUser } from "@/lib/auth";
import { getUserProfile } from "@/lib/colosseum/user";
import { viewerScope } from "@/lib/colosseum/viewer";
import { listSavedBlocks } from "@/lib/colosseum/saved";
import SavedView from "@/components/saved-view";

// The signed-in user's saved blocks. Private: there is no way to view someone
// else's, so the page reads only the session's own.
export default async function SavedPage() {
  const user = await getSessionUser();
  if (!user) redirect("/auth/login");
  const profile = await getUserProfile(user.id);
  if (!profile) redirect("/auth/onboarding");

  const { items, nextCursor, hasMore } = await listSavedBlocks(await viewerScope(user.id));
  return <SavedView items={items} cursor={nextCursor} hasMore={hasMore} viewerId={user.id} />;
}
