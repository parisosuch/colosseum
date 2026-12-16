"use client";

import { Suspense, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { RotateCw } from "lucide-react";

import { loadMoreActivity } from "@/app/explore/actions";
import type { FeedScope } from "@/lib/colosseum/activity";
import { GradientSpin } from "@/components/gradient-spin";
import { Button } from "@/components/ui/button";
import { createPageGate } from "@/components/explore-pager";
import { useLoadMore } from "@/components/use-load-more";

// Infinite scroll for the Explore feed and a profile's Timeline. Renders as flex siblings of the initial
// rows (so they share the container's gap), appending each server-rendered page
// as an IntersectionObserver sentinel nears the viewport and advancing the
// cursor. Mirrors the channel board's sentinel-based paging.
export function ExploreLoadMore({
  initialCursor,
  initialHasMore,
  scope,
  signedIn,
}: {
  initialCursor: string | null;
  initialHasMore: boolean;
  // Which feed this pages through, passed back to the action with each cursor.
  scope: FeedScope;
  // Gates the onward link at the end of the feed: /users is behind the login
  // gate, and Explore itself is public.
  signedIn: boolean;
}) {
  const [pages, setPages] = useState<ReactNode[]>([]);
  const [cursor, setCursor] = useState(initialCursor);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [loading, setLoading] = useState(false);
  // Set when a page fails. While it's set the sentinel stops firing, so a
  // broken connection doesn't spin on every scroll — the reader retries.
  const [failed, setFailed] = useState(false);

  // One request at a time, each cursor once. `loading` alone can't promise
  // that: two sentinel callbacks can both run before it re-renders.
  const gateRef = useRef<ReturnType<typeof createPageGate> | null>(null);
  gateRef.current ??= createPageGate();

  // `force` is the retry: it's the one caller allowed through after a failure.
  const loadMore = async (force = false) => {
    if (!cursor || !hasMore || (failed && !force)) return;
    const gate = gateRef.current!;
    if (!gate.begin(cursor)) return;
    setFailed(false);
    setLoading(true);
    let ok = false;
    try {
      const res = await loadMoreActivity(cursor, scope);
      setPages((prev) => [...prev, res.rows]);
      setCursor(res.nextCursor);
      setHasMore(res.hasMore);
      ok = true;
    } catch (e) {
      console.error(e);
      setFailed(true);
    } finally {
      gate.end(cursor, ok);
      setLoading(false);
    }
  };

  // Starts the next page as the sentinel nears the bottom of the scroll
  // container. The gate above keeps a repeat callback from refetching.
  const sentinelRef = useLoadMore(() => loadMore());

  return (
    <>
      {/* Each page gets its own Suspense boundary. The rows arrive from the
          server action with their previews (async server components) still
          streaming, so they suspend on first render. Without a boundary here
          the nearest one is the route's loading.tsx, which swaps the whole
          feed for its skeleton: the page collapses, snaps back with the
          sentinel in view, and fires the next load, over and over. */}
      {pages.map((page, i) => (
        <Suspense key={i} fallback={<PageSpinner />}>
          {page}
        </Suspense>
      ))}
      {/* Sentinel: loads the next page as it nears the viewport. */}
      <div ref={sentinelRef} className="h-1 w-full" />
      {loading ? <PageSpinner /> : null}
      {failed ? (
        <div className="flex flex-col items-center gap-3 text-center" aria-live="polite">
          <p className="text-sm text-muted-foreground">Couldn&apos;t load more activity.</p>
          <Button variant="outline" onClick={() => loadMore(true)}>
            <RotateCw />
            Try again
          </Button>
        </div>
      ) : null}
      {/* The true end of the feed, so it reads as "that's everything" rather
          than as a page that quietly stopped loading. */}
      {!hasMore && !loading && !failed ? (
        <div className="flex flex-col items-center gap-2 text-center">
          <p className="text-sm text-muted-foreground">
            {scope.kind === "timeline" ? "That\u2019s everything." : "You\u2019re all caught up."}
          </p>
          {signedIn && scope.kind === "explore" ? (
            <Link href="/users" className="text-sm underline underline-offset-4">
              See how everyone here is connected
            </Link>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function PageSpinner() {
  return (
    <div className="flex w-full items-center justify-center">
      <GradientSpin cellSize={4} pattern="arrow-down" />
    </div>
  );
}
