"use client";

import { Suspense, useRef, useState, type ReactNode } from "react";
import { RotateCw } from "lucide-react";

import { loadMoreSaved } from "@/app/saved/actions";
import type { SavedQuery } from "@/lib/saved-query";
import { GradientSpin } from "@/components/gradient-spin";
import { Button } from "@/components/ui/button";
import { createPageGate } from "@/components/explore-pager";
import { useLoadMore } from "@/components/use-load-more";

// Infinite scroll for the Saved page, the same shape as Explore's: each
// server-rendered page is appended as a flex sibling of the first rows as the
// sentinel nears the bottom of the scroll container.
export function SavedLoadMore({
  initialCursor,
  initialHasMore,
  query,
}: {
  initialCursor: string | null;
  initialHasMore: boolean;
  // The search, type and sort the first page was read under. The parent keys
  // this component by it, so a new query starts paging over.
  query: SavedQuery;
}) {
  const [pages, setPages] = useState<ReactNode[]>([]);
  const [cursor, setCursor] = useState(initialCursor);
  const [hasMore, setHasMore] = useState(initialHasMore);
  const [loading, setLoading] = useState(false);
  // While set, the sentinel stops firing and the reader retries by hand.
  const [failed, setFailed] = useState(false);

  // One request at a time, each cursor once (see explore-pager.ts).
  const gateRef = useRef<ReturnType<typeof createPageGate> | null>(null);
  gateRef.current ??= createPageGate();

  const loadMore = async (force = false) => {
    if (!cursor || !hasMore || (failed && !force)) return;
    const gate = gateRef.current!;
    if (!gate.begin(cursor)) return;
    setFailed(false);
    setLoading(true);
    let ok = false;
    try {
      const res = await loadMoreSaved(cursor, query);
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

  const sentinelRef = useLoadMore(() => loadMore());

  return (
    <>
      {/* A boundary per page: the rows arrive with their previews still
          streaming, and without one the route's loading.tsx would replace the
          whole list (see explore-load-more.tsx). */}
      {pages.map((page, i) => (
        <Suspense key={i} fallback={<PageSpinner />}>
          {page}
        </Suspense>
      ))}
      <div ref={sentinelRef} className="h-1 w-full" />
      {loading ? <PageSpinner /> : null}
      {failed ? (
        <div className="flex flex-col items-center gap-3 text-center" aria-live="polite">
          <p className="text-sm text-muted-foreground">Couldn&apos;t load more saved blocks.</p>
          <Button variant="outline" onClick={() => loadMore(true)}>
            <RotateCw />
            Try again
          </Button>
        </div>
      ) : null}
      {!hasMore && !loading && !failed ? (
        <p className="text-center text-sm text-muted-foreground">
          That&rsquo;s everything you saved.
        </p>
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
