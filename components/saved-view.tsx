import Link from "next/link";
import { Bookmark, SearchX } from "lucide-react";

import type { SavedItem } from "@/lib/colosseum/saved";
import { isDefaultSavedQuery, savedHref, type SavedQuery } from "@/lib/saved-query";
import { blockLabel } from "@/lib/colosseum/block-meta";
import { timeAgo } from "@/lib/utils";
import PageHeader from "@/components/page-header";
import ColumnPreview from "@/components/column-preview";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { UserProfilePicture } from "@/components/user-profile-picture";
import { FOCAL_CARD } from "@/components/explore-view";
import { FeedBlockModal } from "@/components/feed-block-modal";
import { SavedControls } from "@/components/saved-controls";
import { SavedLoadMore } from "@/components/saved-load-more";

// Saved cards load their image eagerly until this many rows in, like Explore.
const EAGER_CARDS = 2;

// One saved block, laid out like an Explore block card: who added it and where
// over when it was saved, then the block itself, which opens the shared modal
// (where the bookmark lives, so unsaving happens in the same place saving did).
// Sync for the same reason ActivityRow is: flex `gap` doesn't apply across an
// async boundary. ColumnPreview carries the async work.
export function SavedRow({
  item,
  viewerId,
  priority = false,
}: {
  item: SavedItem;
  viewerId: string;
  priority?: boolean;
}) {
  const { column } = item;
  const channelHref = `/${item.channelHandle}/${column.channel_id}`;
  const label = `${blockLabel(column)} in ${item.channelTitle}`;
  return (
    <div className="mx-auto flex w-full max-w-md flex-col gap-4">
      <div className="flex flex-col items-center justify-center gap-1 text-center">
        <p className="text-title">
          <Link href={`/${item.creatorHandle}`} className="hover:underline">
            <span className="whitespace-nowrap">
              <span className="mr-1.5 inline-block align-middle">
                <UserProfilePicture
                  avatarUrl={item.creatorAvatarUrl}
                  handle={item.creatorHandle}
                  size="sm"
                />
              </span>
              @{item.creatorHandle}
            </span>
          </Link>{" "}
          <span className="font-normal text-muted-foreground">in</span>{" "}
          <Link href={channelHref} className="hover:underline">
            {item.channelTitle}
          </Link>
        </p>
        <p className="text-caption">Saved {timeAgo(new Date(item.savedAt))}</p>
      </div>
      <FeedBlockModal
        column={column}
        handle={item.channelHandle}
        screenshot={item.screenshot}
        aria={label}
        viewerId={viewerId}
      >
        <div className={FOCAL_CARD}>
          <ColumnPreview column={column} screenshot={item.screenshot ?? null} priority={priority} />
        </div>
      </FeedBlockModal>
      {column.title ? (
        <p className="-mt-2 text-center text-sm font-medium">{column.title}</p>
      ) : null}
    </div>
  );
}

// The Saved page: the viewer's saved blocks under the URL's search, type and
// sort (newest save first by default), with infinite scroll below them.
export default function SavedView({
  items,
  cursor,
  hasMore,
  viewerId,
  query,
}: {
  items: SavedItem[];
  cursor: string | null;
  hasMore: boolean;
  viewerId: string;
  query: SavedQuery;
}) {
  const filtered = !isDefaultSavedQuery(query);
  // With nothing saved at all the toolbar has nothing to act on, so the page is
  // just the empty state. Once a search or filter is what emptied it, the
  // toolbar stays so the reader can change it.
  const showControls = items.length > 0 || filtered;
  return (
    <div className="w-full flex-1 p-6 sm:p-12 space-y-8">
      <PageHeader crumbs={[{ label: "Saved" }]} />
      <div className="space-y-4">
        <p className="text-muted-foreground">
          Blocks you saved to come back to. Only you see these.
        </p>
        {showControls ? <SavedControls query={query} /> : null}
      </div>
      {items.length > 0 ? (
        <div className="flex flex-col items-center gap-16">
          {items.map((item, i) => (
            <SavedRow
              key={item.column.id}
              item={item}
              viewerId={viewerId}
              priority={i < EAGER_CARDS}
            />
          ))}
          <SavedLoadMore
            // A new query is a different list: start its paging over.
            key={savedHref(query)}
            initialCursor={cursor}
            initialHasMore={hasMore}
            query={query}
          />
        </div>
      ) : filtered ? (
        <EmptyState
          icon={SearchX}
          title="No saved blocks match"
          description="Try another search or type, or clear them to see everything you saved."
        >
          <Button asChild variant="secondary">
            <Link href="/saved">Clear search and filters</Link>
          </Button>
        </EmptyState>
      ) : (
        <EmptyState
          icon={Bookmark}
          title="Nothing saved yet"
          description="Open any block and press the bookmark to keep it here for later."
        >
          <Button asChild variant="secondary">
            <Link href="/explore">Go to Explore</Link>
          </Button>
        </EmptyState>
      )}
    </div>
  );
}
