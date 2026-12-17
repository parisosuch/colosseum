"use client";

import PageHeader from "@/components/page-header";
import ColumnComponent, { LIST_GRID, REORDER_HELP_ID } from "@/components/column";
import { useBlockReorder } from "@/components/use-block-reorder";
import { useLoadMore } from "@/components/use-load-more";
import BlockModal from "@/components/block-modal";
import { useNeighbourPrefetch } from "@/components/block-prefetch";
import ConnectChannelButton from "@/components/connect-channel-button";
import type { PickableChannel } from "@/components/add-block-drawer";
import ManageChannelButton from "@/components/manage-channel-button";
import { LeaveChannelButton } from "@/components/leave-channel-button";
import ChannelMembersBar from "@/components/channel-members-bar";
import ExportChannelButton from "@/components/export-channel-button";
import AdminDeleteButton from "@/components/admin-delete-button";
import { ViewToggle } from "@/components/view-toggle";
import CanvasButton from "@/components/canvas-button";
import { previewKey, previewKeys } from "@/lib/block-preview";
import { channelHref, DEFAULT_CHANNEL_QUERY, type ChannelQuery } from "@/lib/canvas/channel-query";
import {
  clearChannelSnapshot,
  isReturningFromCanvas,
  peekChannelSnapshot,
  setLandingRect,
  transitionReady,
  visibleRect,
} from "@/lib/canvas/transition";
import { PAGE_SIZE, SKELETON_COUNT } from "@/lib/pagination";
import { SCREENSHOT_MAX_ATTEMPTS, nextScreenshotPoll, whenVisible } from "@/lib/screenshot-poll";
import ColumnInput, { ColumnUploadProgress, useColumnUpload } from "@/components/column-input";
import ChannelControls from "@/components/channel-controls";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { GradientSpin } from "@/components/gradient-spin";
import type { Channel } from "@/lib/colosseum/channel";
import type { ChannelMember } from "@/lib/colosseum/member";
import type { Column, ColumnFilter, ColumnSort } from "@/lib/colosseum/column";
import type { ColumnScreenshot } from "@/lib/colosseum/screenshot-data";
import {
  adminDeleteChannelAction,
  getChannelColumnCountAction,
  getChannelColumnsAction,
  getColumnNeighboursAction,
  getScreenshotsForUrlsAction,
  reorderColumnAction,
} from "@/lib/colosseum/actions";
import { Inbox, Plus, SearchX, Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import { useShare } from "@/components/share-context";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

// How many cards load their thumbnail eagerly; the rest are lazy and wait until
// they're scrolled near. The grid tops out at six columns (2xl), so six covers
// the widest first row — the row LCP is usually measured against — and costs at
// most a few extra requests on a narrow screen. List rows are 40px thumbnails,
// so many more of them fit above the fold before scrolling starts.
const EAGER_GRID_THUMBS = 6;
const EAGER_LIST_THUMBS = 16;

// One placeholder tile, sized to match a real block in the current view (square
// card in grid, compact row in list). Keeps the layout from reflowing when
// blocks swap in.
function BlockSkeleton({ view }: { view: "grid" | "list" }) {
  if (view === "list") {
    return (
      <div className={`border-b px-2 py-2 ${LIST_GRID}`}>
        <div className="flex items-center gap-2">
          <Skeleton className="size-10 shrink-0" />
          <Skeleton className="h-4 w-2/3" />
        </div>
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="hidden h-4 w-2/3 sm:block" />
        <Skeleton className="hidden h-3 w-1/2 sm:block" />
      </div>
    );
  }
  return (
    <div className="w-full">
      {/* rounded-lg rather than the Skeleton default, so the placeholder tile
          has the same corner as the real card it stands in for. */}
      <Skeleton className="w-full aspect-square border rounded-lg" />
      {/* Two caption lines, matching a real card's title + timestamp. The
          wrappers are divs, not <p>: Skeleton renders a div, which a paragraph
          may not contain, and all these carry is the caption line-height. */}
      <div className="pt-1 text-xs">
        <Skeleton className="inline-block h-3 w-2/3 align-middle" />
      </div>
      <div className="text-xs">
        <Skeleton className="inline-block h-3 w-1/3 align-middle" />
      </div>
    </div>
  );
}

// Nothing to show. Distinguishes an empty channel from a filter that matched
// nothing — the second is a control the viewer can undo, and in list view both
// used to render as a bare table header over no rows. The filtered case carries
// the way out; a filter that hides everything and offers no exit is a dead end.
// `onAdd` puts the "Add block" button inside the empty state (list view), where
// it replaces the standalone button rather than stacking under it.
function EmptyBlocks({
  filtered,
  onClearFilters,
  onAdd,
  className,
}: {
  filtered: boolean;
  onClearFilters: () => void;
  onAdd?: () => void;
  className?: string;
}) {
  if (filtered) {
    return (
      <EmptyState
        icon={SearchX}
        title="Nothing matches"
        description="No block in this channel matches the current search and filter."
        className={className}
      >
        <Button variant="outline" size="sm" onClick={onClearFilters}>
          Clear filters
        </Button>
      </EmptyState>
    );
  }
  return (
    <EmptyState
      icon={Plus}
      title="No blocks yet"
      description="Paste a link, drop a file, or type a note to start this channel."
      className={className}
    >
      {onAdd ? (
        <Button variant="outline" size="sm" onClick={onAdd}>
          Add block
        </Button>
      ) : null}
    </EmptyState>
  );
}

// The slice of the session user the board (and ColumnInput) actually needs —
// the channel page passes the Better Auth session user, which satisfies this.
export type SessionUser = { id: string };

type ChannelBoardProps = {
  channel: Channel;
  handle: string;
  isOwner: boolean;
  // Whether the viewer is an invited member (never the owner). Shows the
  // self-service Leave button.
  isMember: boolean;
  // Whether the viewer is an instance admin. Unlocks moderation (deleting other
  // people's public/open channels and blocks); never applies to private channels.
  isAdmin: boolean;
  // Whether the viewer may add blocks: owner (public), anyone signed in (open),
  // or owner/member (private). Gates every add-block affordance below.
  canContribute: boolean;
  user: SessionUser | null;
  initialCount: number;
  newestAt: string | null;
  // Created-on formatted on the server, so the absolute date can't shift with
  // the client timezone and cause a hydration mismatch.
  createdOnLabel: string;
  // The viewer's own channels, for the block modal's "Move" picker (owner only)
  // and the "Connect to channel" button (any viewer). Empty when signed out.
  channels: PickableChannel[];
  // The channel's invited members (empty for open/solo channels), and the owner's
  // avatar, for the collaborators bar. Held as state so the settings editor's
  // add/remove updates the bar live.
  members: ChannelMember[];
  ownerAvatarUrl: string | null;
  // The first page of blocks, server-rendered so the grid paints without a
  // hydrate + server-action round-trip. Seeds `columns`; the mount fetch is
  // skipped while the controls are still at their defaults.
  initialColumns: Column[];
  // Cached screenshots for the first page's URL blocks (entries, not a Map — a
  // Map isn't needed on the wire), so previews paint without a second fetch.
  initialScreenshots: [string, ColumnScreenshot][];
  // The `?block=` deep-linked block, already visibility-checked by the page, so
  // a shared link paints with its modal open. Resolved server-side because the
  // block can be older than `initialColumns`, which stops at one page.
  initialBlock: Column | null;
  initialBlockScreenshot: ColumnScreenshot | null;
  // The controls the page was rendered with, from the URL's query
  // (lib/canvas/channel-query.ts). `initialColumns` is that query's first page,
  // and `initialFilteredCount` its match count when it filters anything.
  initialQuery?: ChannelQuery;
  initialFilteredCount?: number | null;
  // Show the canvas button: to anyone who can contribute, and to everyone else
  // (a channel link's holder included) once the canvas exists.
  showCanvasButton?: boolean;
};

export default function ChannelBoard({
  channel: initialChannel,
  handle,
  isOwner,
  isMember,
  isAdmin,
  canContribute,
  user,
  initialCount,
  newestAt: initialNewestAt,
  createdOnLabel,
  channels,
  members: initialMembers,
  ownerAvatarUrl,
  initialColumns,
  initialScreenshots,
  initialBlock,
  initialBlockScreenshot,
  initialQuery = DEFAULT_CHANNEL_QUERY,
  initialFilteredCount = null,
  showCanvasButton = false,
}: ChannelBoardProps) {
  const router = useRouter();
  // Set on a share-link page: reads go through the link's token, and the URLs
  // the board writes stay under /s/<token>.
  const share = useShare();
  const token = share?.token;
  const [members, setMembers] = useState<ChannelMember[]>(initialMembers);
  const [channel, setChannel] = useState<Channel>(initialChannel);
  const [columns, setColumns] = useState<Column[]>(initialColumns);
  const [screenshots, setScreenshots] = useState<Map<string, ColumnScreenshot>>(() => {
    const map = new Map(initialScreenshots);
    // The deep-linked block can be past the first page, so its preview isn't in
    // initialScreenshots — seed it or the opened modal shows an empty frame.
    const initialKey = initialBlock ? previewKey(initialBlock) : null;
    if (initialKey && initialBlockScreenshot) {
      map.set(initialKey, initialBlockScreenshot);
    }
    return map;
  });

  const screenshotFor = useCallback(
    (column: Column) => {
      const key = previewKey(column);
      return key ? screenshots.get(key) : undefined;
    },
    [screenshots],
  );

  // Channel-wide stats, kept independent of the paged/filtered `columns` list so
  // the meta panel always reflects the whole channel.
  const [totalCount, setTotalCount] = useState(initialCount);
  const [newestAt, setNewestAt] = useState<string | null>(initialNewestAt);

  // Search / filter / sort controls. `debouncedSearch` is what actually drives
  // the query, so typing doesn't fire a request per keystroke.
  //
  // All four controls start from the URL's query, which the page rendered
  // `initialColumns` with, so the mount doesn't refetch the page on screen;
  // and they're written back to it, so Back from the canvas, a reload and a
  // shared link come back to the same board.
  const [search, setSearch] = useState(initialQuery.q);
  const [debouncedSearch, setDebouncedSearch] = useState(initialQuery.q);
  const [typeFilter, setTypeFilter] = useState<ColumnFilter>(initialQuery.type);
  const [sort, setSort] = useState<ColumnSort>(initialQuery.sort);

  // Paging state for the current control selection. Seeded from the
  // server-rendered first page, so nothing loads on mount.
  const [loadingPage, setLoadingPage] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(initialColumns.length === PAGE_SIZE);
  // How many blocks the current search/filter matches, channel-wide. Null while
  // nothing is filtered (the answer is then the channel's own length) and while
  // the count for a new selection is still in flight.
  const [filteredCount, setFilteredCount] = useState<number | null>(initialFilteredCount);

  // Grid (square cards) vs list (Are.na-style table) layout for the block area.
  const [view, setView] = useState<"grid" | "list">(initialQuery.view);
  // In table view the block input is collapsed behind an "Add block" button.
  const [adding, setAdding] = useState(false);

  // Which block's modal is open, so it can step to a sibling block in place.
  // Seeded from the `?block=` deep link so a shared URL opens straight into it.
  const [openId, setOpenId] = useState<number | null>(initialBlock?.id ?? null);
  const openBlock = useCallback((id: number) => setOpenId(id), []);

  // A block being read that the board hasn't loaded: the `?block=` deep link
  // when it points past the first page, and whatever the arrows step to from
  // there. Its neighbours can't come from `columns` — it isn't in it — so they
  // are resolved against the whole channel below.
  const [detached, setDetached] = useState<Column | null>(initialBlock);
  const [detachedSiblings, setDetachedSiblings] = useState<{
    prev: Column | null;
    next: Column | null;
  }>({ prev: null, next: null });

  const openIndex = openId == null ? -1 : columns.findIndex((c) => c.id === openId);
  // The detached block is only authoritative while it really is absent from
  // `columns`: step back into the loaded prefix and ordinary index navigation
  // takes over again.
  const detachedColumn =
    openIndex < 0 && openId != null && detached?.id === openId ? detached : null;

  // URLs whose screenshot is being captured in the background. The hydrate
  // effect skips these so the row keeps showing a spinner (instead of resolving
  // to an empty preview) until the capture lands.
  const [capturing, setCapturing] = useState<Set<string>>(new Set());

  // Blocks can also arrive with no screenshot yet from outside this session —
  // the REST API captures previews asynchronously, so a freshly created (or
  // just-migrated) url block may take a few seconds to a couple minutes before
  // one lands. Retry count per URL, so the hydrate effect below keeps polling
  // instead of caching "no preview" on the very first miss. Not component
  // state: a bump doesn't need its own render.
  const screenshotRetries = useRef(new Map<string, number>());
  // Html blocks whose source was saved in the editor, by preview key, with the
  // server time of the save. A picture captured before then shows the old
  // source, so the poll keeps waiting for a newer one.
  const staleBefore = useRef(new Map<string, string>());
  // ponytail: polled with backoff + an attempt cap (no websocket/SSE); bump
  // this to re-run the hydrate effect, either off a timer or when a hidden tab
  // comes back.
  const [pollTick, setPollTick] = useState(0);

  // Which blocks need a screenshot resolved. The loaded ones, plus a detached
  // block being read: it isn't in `columns`, so without this a link block
  // arrived at by arrowing past the loaded page shows an empty preview frame.
  const screenshotTargets = useMemo(
    () => (detachedColumn ? [...columns, detachedColumn] : columns),
    [columns, detachedColumn],
  );

  const metaData = useMemo(() => {
    let lastModified = "-";
    if (newestAt) {
      const diffInDays = Math.floor((Date.now() - new Date(newestAt).getTime()) / 86400000);
      lastModified = diffInDays === 0 ? "Today" : `${diffInDays} days ago`;
    }

    return [
      { title: "Created On", data: createdOnLabel },
      { title: "Last Modified", data: lastModified },
      { title: "Length", data: totalCount.toString() },
    ];
  }, [createdOnLabel, newestAt, totalCount]);

  // Debounce the search box so each keystroke doesn't fire a query.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  // Skip the first run of the effect below: it fires on mount with the controls
  // at their defaults, which is exactly the page the server already rendered
  // into `columns`. Any later control change still refetches.
  const skipInitialFetch = useRef(true);

  // Whether the board is showing a subset of the channel. Sort doesn't narrow
  // anything, so it isn't part of this.
  const isFiltered = debouncedSearch.trim() !== "" || typeFilter !== "all";
  // The channel has no blocks at all, as opposed to a filter that matched none.
  // A contributor then gets one way to add the first block, never two stacked:
  // the input tile in grid view, the empty state's own "Add block" in list view.
  const channelEmpty = columns.length === 0 && !loadingPage && !isFiltered;
  const clearFilters = () => {
    setSearch("");
    setTypeFilter("all");
  };

  // Load (or reload) the first page whenever the channel or any control changes.
  // The previous list stays on screen until the new one resolves — the grid dims
  // rather than emptying — so changing a control doesn't flash a blank board.
  useEffect(() => {
    if (skipInitialFetch.current) {
      skipInitialFetch.current = false;
      return;
    }

    let cancelled = false;
    setLoadingPage(true);
    setFilteredCount(null);
    (async () => {
      try {
        // The count is what the controls report; it's a separate query because
        // the page is capped at PAGE_SIZE and can't answer "how many matched".
        const [first, matched] = await Promise.all([
          getChannelColumnsAction(
            channel.id,
            { search: debouncedSearch, type: typeFilter, sort, limit: PAGE_SIZE, offset: 0 },
            token,
          ),
          isFiltered
            ? getChannelColumnCountAction(
                channel.id,
                { search: debouncedSearch, type: typeFilter },
                token,
              )
            : Promise.resolve(null),
        ]);
        if (cancelled) return;
        setColumns(first);
        setHasMore(first.length === PAGE_SIZE);
        setFilteredCount(matched);
      } catch (e) {
        console.error(e);
        if (!cancelled) toast.error("Failed to load columns.");
      } finally {
        if (!cancelled) setLoadingPage(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [channel.id, debouncedSearch, typeFilter, sort, isFiltered, token]);

  // Append the next page. Offset is the count already loaded.
  const loadMore = useCallback(async () => {
    if (loadingMore || loadingPage || !hasMore) return;

    setLoadingMore(true);
    try {
      const next = await getChannelColumnsAction(
        channel.id,
        {
          search: debouncedSearch,
          type: typeFilter,
          sort,
          limit: PAGE_SIZE,
          offset: columns.length,
        },
        token,
      );
      setColumns((prev) => [...prev, ...next]);
      setHasMore(next.length === PAGE_SIZE);
    } catch (e) {
      console.error(e);
    } finally {
      setLoadingMore(false);
    }
  }, [
    channel.id,
    loadingMore,
    loadingPage,
    hasMore,
    debouncedSearch,
    typeFilter,
    sort,
    columns.length,
    token,
  ]);

  // Load the next page as a sentinel below the grid nears the bottom of the
  // scroll container.
  const sentinelRef = useLoadMore(() => loadMore());

  // Hydrate screenshots for the loaded URL columns in one batched (chunked)
  // query instead of each ColumnComponent fetching its own. Runs as pages
  // append; only URLs not already resolved are fetched.
  useEffect(() => {
    const missing = previewKeys(screenshotTargets).filter(
      (key) => !screenshots.has(key) && !capturing.has(key),
    );

    if (missing.length === 0) {
      return;
    }

    // A tab nobody is looking at shouldn't spend server actions on previews it
    // isn't painting. Sit the round out and pick it back up on the way in.
    if (document.hidden) {
      return whenVisible(document, () => setPollTick((t) => t + 1));
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopWaiting: (() => void) | null = null;

    (async () => {
      try {
        const fetched = new Map(await getScreenshotsForUrlsAction(missing, token));
        if (cancelled) return;

        // Collect into a plain Map first and only call setScreenshots if
        // something actually resolved. `screenshots` is a dependency of this
        // same effect — writing a new Map reference on every round (even one
        // where every URL is still pending) would retrigger this effect
        // immediately, cascading into itself and orphaning whatever the round
        // scheduled below (each instance gets cancelled by the next before its
        // own timer fires). Skipping the write when nothing changed is what
        // keeps the backoff real instead of racing itself.
        let pendingAttempts: number | null = null;
        const updates = new Map<string, ColumnScreenshot>();
        for (const url of missing) {
          const row = fetched.get(url);
          const savedAt = staleBefore.current.get(url);
          const outdated = !!savedAt && !!row && (row.captured_at ?? "") < savedAt;
          if (row?.image_url && !outdated) {
            updates.set(url, row);
            screenshotRetries.current.delete(url);
            staleBefore.current.delete(url);
            continue;
          }
          if (fetched.has(url) && !outdated) {
            // A row exists but has no image — capture ran and failed
            // permanently. Settle now; no point polling further.
            updates.set(url, row!);
            screenshotRetries.current.delete(url);
            continue;
          }
          // No row at all yet — it may still be capturing (this block could've
          // been created via the API, or by another session). Keep polling a
          // bounded number of times before settling on "no preview" for good.
          const attempts = (screenshotRetries.current.get(url) ?? 0) + 1;
          screenshotRetries.current.set(url, attempts);
          if (attempts >= SCREENSHOT_MAX_ATTEMPTS) {
            // An edited block whose new capture never landed keeps the picture
            // it had.
            updates.set(url, row ?? { url, image_url: null, title: null, captured_at: null });
            staleBefore.current.delete(url);
          } else {
            pendingAttempts = Math.min(pendingAttempts ?? attempts, attempts);
          }
        }

        if (updates.size > 0) {
          setScreenshots((prev) => {
            const next = new Map(prev);
            for (const [url, row] of updates) next.set(url, row);
            return next;
          });
        }

        const decision = nextScreenshotPoll(pendingAttempts, document.hidden);
        if (decision.kind === "schedule") {
          timer = setTimeout(() => {
            if (!cancelled) setPollTick((t) => t + 1);
          }, decision.delayMs);
        } else if (decision.kind === "await-visible") {
          // Went to the background mid-round. No point holding a timer that
          // would fire into a hidden tab and be turned away by the guard
          // above; wait for the tab to come back instead.
          stopWaiting = whenVisible(document, () => {
            if (!cancelled) setPollTick((t) => t + 1);
          });
        }
      } catch (e) {
        console.error(e);
      }
    })();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
      stopWaiting?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pollTick only retriggers the effect; it's not read inside.
  }, [screenshotTargets, screenshots, capturing, pollTick, token]);

  // A new block is the newest and bumps the channel length; reflect that in the
  // stats without refetching the whole channel.
  const handleBlockAdded = useCallback(() => {
    setTotalCount((c) => c + 1);
    setNewestAt(new Date().toISOString());
    // Close the table view's add-block modal.
    setAdding(false);
  }, []);

  // One upload path for the whole board: the input tile, the list view's
  // add-block dialog, and the board-wide drop target below all feed it, so a
  // file lands the same way wherever it was let go.
  const uploader = useColumnUpload({
    user,
    channel,
    setColumns,
    onBlockAdded: handleBlockAdded,
  });

  // Dragging files anywhere over the board. Counted, not a boolean: dragenter
  // and dragleave fire for every element the pointer crosses, so a plain flag
  // clears itself the moment the drag passes over a card.
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);

  // Only file drags — dragging selected text across the page shouldn't put a
  // "drop to upload" sheet over the channel.
  const isFileDrag = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");

  const boardDragProps = canContribute
    ? {
        onDragEnter: (e: React.DragEvent) => {
          if (!isFileDrag(e)) return;
          dragDepth.current += 1;
          setDragging(true);
        },
        onDragOver: (e: React.DragEvent) => {
          if (!isFileDrag(e)) return;
          // Without this the browser navigates away to the dropped file.
          e.preventDefault();
        },
        onDragLeave: (e: React.DragEvent) => {
          if (!isFileDrag(e)) return;
          // No relatedTarget means the drag left the window rather than moving
          // onto another element, and there'll be no matching enter to balance.
          dragDepth.current = e.relatedTarget === null ? 0 : Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        },
        onDrop: (e: React.DragEvent) => {
          if (!isFileDrag(e)) return;
          e.preventDefault();
          dragDepth.current = 0;
          setDragging(false);
          if (e.dataTransfer.files?.length) void uploader.uploadFiles(e.dataTransfer.files);
        },
      }
    : {};

  const beginCapture = useCallback((url: string) => {
    setCapturing((prev) => new Set(prev).add(url));
    // A previous attempt for this URL may have already settled to "no
    // preview" (this block's own prior instance, or a sibling block sharing
    // the URL) — clear it and the exhausted retry count so this fresh
    // attempt starts from a real loading state instead of instantly
    // re-showing the stale failure.
    screenshotRetries.current.delete(url);
    setScreenshots((prev) => {
      if (!prev.has(url)) return prev;
      const next = new Map(prev);
      next.delete(url);
      return next;
    });
  }, []);

  // The screenshot landed: stop treating the URL as capturing and drop it from
  // the cache so the hydrate effect refetches the now-captured preview.
  const refreshScreenshot = useCallback((url: string) => {
    setCapturing((prev) => {
      const next = new Set(prev);
      next.delete(url);
      return next;
    });
    setScreenshots((prev) => {
      const next = new Map(prev);
      next.delete(url);
      return next;
    });
  }, []);

  // An html block was saved from the editor: show its card as pending until
  // the recapture lands.
  const handleHtmlSaved = useCallback((column: Column, savedAt: string) => {
    const key = previewKey(column);
    if (!key) return;
    staleBefore.current.set(key, savedAt);
    screenshotRetries.current.delete(key);
    setScreenshots((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const openColumn = openIndex >= 0 ? columns[openIndex] : detachedColumn;

  const hasPrev = detachedColumn ? detachedSiblings.prev != null : openIndex > 0;
  // Past the last loaded block there can still be more of the channel. The
  // arrow stays live and fetches the next page, instead of dead-ending at
  // whatever the last scroll happened to load.
  const hasNext = detachedColumn
    ? detachedSiblings.next != null
    : openIndex >= 0 && (openIndex < columns.length - 1 || hasMore);

  // Set when Next ran out of loaded blocks: the step is owed until the page it
  // asked for lands.
  const [pendingNext, setPendingNext] = useState(false);

  // Step the open modal to an adjacent block. Clamps at the ends of the channel
  // (not at the end of what's loaded, and not at a deep-linked block's own id).
  const navigate = useCallback(
    (dir: -1 | 1) => {
      if (detachedColumn) {
        const target = dir === 1 ? detachedSiblings.next : detachedSiblings.prev;
        if (!target) return;
        setDetached(target);
        setOpenId(target.id);
        return;
      }
      if (openIndex < 0) return;
      const target = columns[openIndex + dir];
      if (target) {
        setOpenId(target.id);
      } else if (dir === 1 && hasMore) {
        setPendingNext(true);
        void loadMore();
      }
    },
    [columns, openIndex, detachedColumn, detachedSiblings, hasMore, loadMore],
  );

  // The page Next asked for has landed (or the request went nowhere): take the
  // owed step, or drop it. The modal covers the infinite-scroll sentinel, so
  // this is the only thing that pages a channel while a block is open.
  useEffect(() => {
    if (!pendingNext || loadingMore) return;
    const i = openId == null ? -1 : columns.findIndex((c) => c.id === openId);
    const target = i >= 0 ? columns[i + 1] : undefined;
    if (target) setOpenId(target.id);
    setPendingNext(false);
  }, [pendingNext, loadingMore, columns, openId]);

  // Resolve a detached block's neighbours against the whole channel, in the
  // order the board is currently showing. Without this a shared `?block=` link
  // to anything past the first page opens with both arrows dead.
  useEffect(() => {
    const id = detachedColumn?.id;
    if (id == null) return;

    let cancelled = false;
    setDetachedSiblings({ prev: null, next: null });
    (async () => {
      try {
        const siblings = await getColumnNeighboursAction(
          channel.id,
          id,
          { search: debouncedSearch, type: typeFilter, sort },
          token,
        );
        if (!cancelled) setDetachedSiblings(siblings);
      } catch (e) {
        console.error(e);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [detachedColumn?.id, channel.id, debouncedSearch, typeFilter, sort, token]);

  // Whether blocks can be dragged into a new order right now. Three conditions,
  // each answering a question the feature can't dodge:
  //
  //  - `isOwner`: a block's place is stored on its row, so one person's reorder
  //    rearranges the board for everyone. That is the channel's arrangement,
  //    not the viewer's, so it follows ownership rather than the contributor
  //    rule that governs adding blocks. The action enforces the same thing; this
  //    only decides whether to draw the handles.
  //  - `sort === "manual"`: every other sort is computed from the block itself,
  //    so a drag under "Title A–Z" would be undone by the next read.
  //  - `!isFiltered`: dragging card 3 above card 1 in a filtered grid is
  //    ambiguous, because the blocks the filter hid still sit between them and
  //    the drop can't say which side of those it means. The order shown is real
  //    either way — it just can't be edited through a partial view.
  const canReorder = isOwner && sort === "manual" && !isFiltered;

  // The element the cards are in, so the reorder hook can measure them. One ref
  // for both views; it reads `[data-column-id]`, so the grid's add-block tile
  // and the list's header row are simply not cards.
  const blockAreaRef = useRef<HTMLDivElement | null>(null);

  const blockLabel = useCallback((c: Column) => c.title || c.url || "Untitled block", []);
  const commitReorder = useCallback(async (id: number, afterId: number | null) => {
    await reorderColumnAction(id, afterId);
  }, []);

  const reorder = useBlockReorder<Column>({
    enabled: canReorder,
    containerRef: blockAreaRef,
    items: columns,
    setItems: setColumns,
    axis: view === "list" ? "vertical" : "horizontal",
    label: blockLabel,
    commit: commitReorder,
  });

  // Warm the blocks either side of the open one — their media and their comment
  // thread — so stepping with ← / → arrives on something already loaded. Inert
  // while the modal is closed (openIndex is -1).
  useNeighbourPrefetch(columns, openIndex, screenshots);

  // If the open block leaves the list (deleted, or filtered out by a control
  // change), close the modal instead of stranding it on a gone block. A
  // detached block is exempt — it legitimately isn't in `columns` when it sits
  // past the first page, and closing it would defeat the whole deep link.
  useEffect(() => {
    if (openId != null && openId !== detached?.id && !columns.some((c) => c.id === openId)) {
      setOpenId(null);
    }
  }, [columns, openId, detached?.id]);

  // Keep the URL in step with the modal, so a permalink can be copied from the
  // address bar and Back closes the modal rather than leaving the channel.
  // history.pushState (not router.push) because this is the same route either
  // way — a router navigation would re-run the server component and throw away
  // the loaded pages behind the modal.
  //
  // Opening pushes an entry so Back can pop it; stepping between blocks with
  // the arrows replaces, or a walk through a channel would bury the entry the
  // user actually arrived on. `skipUrlSync` covers the popstate-driven updates,
  // where the URL is already what it should be.
  const skipUrlSync = useRef(true);
  const lastOpenId = useRef<number | null>(openId);
  useEffect(() => {
    if (skipUrlSync.current) {
      skipUrlSync.current = false;
      lastOpenId.current = openId;
      return;
    }
    const base = share?.base ?? `/${handle}/${channel.id}`;
    const url = channelHref(base, currentQuery.current, { block: openId });
    // Stepping between blocks: replace. Opening or closing: push.
    const stepping = openId != null && lastOpenId.current != null;
    lastOpenId.current = openId;
    if (stepping) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
  }, [openId, handle, channel.id, share?.base]);

  // Back/forward: read the modal state back out of the URL. Same-route history
  // moves don't re-render the server component, so nothing else would notice.
  useEffect(() => {
    const onPopState = () => {
      const block = new URLSearchParams(window.location.search).get("block");
      const id = block ? parseInt(block, 10) : NaN;
      skipUrlSync.current = true;
      setOpenId(Number.isNaN(id) ? null : id);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // The controls as the URL should say them. A ref as well, so the modal's URL
  // sync above keeps the query without re-running on every keystroke.
  const query: ChannelQuery = useMemo(
    () => ({ sort, type: typeFilter, q: debouncedSearch, view }),
    [sort, typeFilter, debouncedSearch, view],
  );
  const currentQuery = useRef(query);
  currentQuery.current = query;

  // Write the controls into the URL. replaceState rather than a router
  // navigation, which would re-run the server component for a URL the board
  // already shows; and replace, not push, so Back leaves the channel instead of
  // stepping through every filter that was tried.
  const skipQuerySync = useRef(true);
  useEffect(() => {
    if (skipQuerySync.current) {
      skipQuerySync.current = false;
      return;
    }
    const base = share?.base ?? `/${handle}/${channel.id}`;
    const block = new URLSearchParams(window.location.search).get("block");
    window.history.replaceState(null, "", channelHref(base, query, { block }));
  }, [query, handle, channel.id, share?.base]);

  // Where this board lives, and so where Back from the canvas returns to.
  const channelPath = share?.base ?? `/${handle}/${channel.id}`;

  // Back from the canvas: put the scroll where it was, after loading as many
  // blocks as were loaded then, and tell the close transition where the board
  // lands. A fresh visit has no snapshot and starts at the top.
  useEffect(() => {
    if (share) return;
    const href = channelHref(channelPath, currentQuery.current);
    const returning = isReturningFromCanvas(channelPath);
    const snap = peekChannelSnapshot(channelPath, href);
    let cancelled = false;
    // Timers rather than animation frames: during the close transition the
    // browser holds rendering until this page says it's ready, so a frame
    // callback wouldn't run until the transition gave up waiting.
    const land = () => {
      if (cancelled) return;
      if (snap) {
        const root = document.querySelector<HTMLElement>("[data-scroll-root]");
        if (root) root.scrollTop = snap.scrollTop;
      }
      if (returning) {
        clearChannelSnapshot(href);
        // Focus goes back to what opened the canvas.
        document
          .querySelector<HTMLElement>('a[aria-label="Open canvas"]')
          ?.focus({ preventScroll: true });
      }
      setLandingRect(visibleRect(blockAreaRef.current));
      transitionReady("channel");
    };
    const missing = snap ? Math.min(snap.loaded, 1000) - initialColumns.length : 0;
    if (missing > 0 && hasMore) {
      void getChannelColumnsAction(channel.id, {
        search: currentQuery.current.q,
        type: currentQuery.current.type,
        sort: currentQuery.current.sort,
        limit: missing,
        offset: initialColumns.length,
      })
        .then((more) => {
          if (cancelled) return;
          setColumns((prev) => [...prev, ...more]);
          setHasMore(more.length === missing);
          // Let React commit the new cards before scrolling to them.
          setTimeout(land, 50);
        })
        .catch(() => land());
    } else {
      setTimeout(land, 0);
    }
    return () => {
      cancelled = true;
    };
    // Runs once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="relative w-full p-6 sm:p-12 space-y-8" {...boardDragProps}>
      {/* Drop anywhere. The input tile is one cell of the grid and isn't on the
          page at all in list view, so a drag from outside the browser used to
          have a 2.5%-of-the-board target and no feedback until it found it. */}
      {dragging ? (
        <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/85 p-6">
          <div className="flex flex-col items-center gap-3 rounded-lg border-2 border-dashed px-10 py-8 text-center">
            <Upload className="size-8 text-muted-foreground" />
            <p className="text-heading">Drop to add blocks</p>
            <p className="text-caption">Images, videos, PDFs and Markdown files.</p>
          </div>
        </div>
      ) : null}
      <ColumnUploadProgress uploader={uploader} />
      <div data-vt="header">
        <PageHeader crumbs={[{ label: handle, href: `/${handle}` }, { label: channel.title }]} />
      </div>
      <div className="flex items-center gap-2">
        {isOwner ? (
          <ManageChannelButton
            channel={channel}
            handle={handle}
            onUpdated={setChannel}
            members={members}
            setMembers={setMembers}
          />
        ) : null}
        {isMember ? (
          <LeaveChannelButton
            channelId={channel.id}
            handle={handle}
            title={channel.title}
            isPrivate={channel.private}
          />
        ) : null}
        {/* Any signed-in viewer can nest a public channel into one of their own —
            into an existing channel or one created from the picker, so this
            shows even when they have none yet. */}
        {!channel.private && user ? (
          <ConnectChannelButton channelId={channel.id} channels={channels} />
        ) : null}
        <ExportChannelButton channel={channel} />
        {/* Admin moderation: delete someone else's public/open channel. */}
        {isAdmin && !isOwner && !channel.private ? (
          <AdminDeleteButton
            label="Delete channel"
            description="Delete this public channel and all of its blocks as an admin. This can’t be undone."
            onDelete={async () => {
              await adminDeleteChannelAction(channel.id);
              router.push(`/${handle}`);
            }}
          />
        ) : null}
        <ViewToggle view={view} onChange={setView} />
        {showCanvasButton ? (
          <CanvasButton
            channelPath={channelPath}
            channelHref={channelHref(channelPath, query)}
            loaded={columns.length}
            boardRef={blockAreaRef}
          />
        ) : null}
      </div>
      <div className="flex flex-col space-y-4">
        {channel.description ? (
          <div className="flex flex-col">
            <h2 className="text-label">Description</h2>
            <p className="max-w-[68ch]">{channel.description}</p>
          </div>
        ) : null}
        {channel.tags.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {channel.tags.map((tag) => (
              <Badge key={tag} variant="secondary">
                #{tag}
              </Badge>
            ))}
          </div>
        ) : null}
        <ChannelMembersBar ownerHandle={handle} ownerAvatarUrl={ownerAvatarUrl} members={members} />
        <div className="flex flex-col">
          <h2 className="text-label">Meta</h2>
          {metaData.map((meta, index) => (
            <div key={index} className="flex w-full max-w-sm justify-between">
              <h3 className="text-sm">{meta.title}</h3>
              <p className="font-mono">{meta.data}</p>
            </div>
          ))}
        </div>
      </div>

      {totalCount > 0 ? (
        <div className="flex flex-col gap-2">
          <ChannelControls
            search={search}
            onSearchChange={setSearch}
            type={typeFilter}
            onTypeChange={setTypeFilter}
            sort={sort}
            onSortChange={setSort}
          />
          {/* What the controls actually selected. The Meta panel's Length is the
              channel's, and stays the channel's; a search matching three blocks
              used to report the other four hundred and nothing else. */}
          <p className="text-caption" aria-live="polite">
            {loadingPage ? (
              <span className="inline-flex items-center gap-2">
                <GradientSpin cellSize={3} />
                Loading…
              </span>
            ) : isFiltered ? (
              `${filteredCount ?? columns.length} of ${totalCount} blocks`
            ) : (
              `${totalCount} blocks`
            )}
          </p>
          {/* Manual sort is selected but the board can't be arranged. Saying
              which of the two reasons applies is the difference between "this
              is broken" and "clear the search". */}
          {isOwner && sort === "manual" && isFiltered ? (
            <p className="text-caption">
              Clear the search and type filter to rearrange blocks — a drop inside a partial view
              can’t say where it lands.
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Read out when a block is lifted, moved and dropped. Assertive because
          a move only exists as a change of position: with nothing announced,
          the arrow key does nothing a screen reader can report. */}
      <p aria-live="assertive" aria-atomic="true" className="sr-only">
        {reorder.message}
      </p>
      <p id={REORDER_HELP_ID} className="sr-only">
        Press space to lift this block, the arrow keys to move it, space again to drop it, and
        escape to put it back.
      </p>

      {/* A viewer who can't add blocks gets no add affordance, the icon included. */}
      {!canContribute && totalCount === 0 ? (
        <EmptyState icon={Inbox} title="No blocks yet" description="This channel is empty." />
      ) : (
        <>
          {/* The list on screen belongs to the previous selection until the new
              one lands: dimmed and inert rather than cleared, so a control
              change neither flashes an empty board nor reads as finished. */}
          <div
            ref={blockAreaRef}
            aria-busy={loadingPage}
            className={
              loadingPage && columns.length > 0
                ? "pointer-events-none opacity-50 transition-opacity"
                : "transition-opacity"
            }
          >
            {view === "list" ? (
              // Table view: the block input collapses behind an "Add block"
              // button, then a plain header + full-width rows (see column.tsx).
              <div className="flex flex-col gap-2">
                {canContribute && !channelEmpty ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-fit"
                    onClick={() => setAdding(true)}
                  >
                    <Plus />
                    Add block
                  </Button>
                ) : null}
                <div>
                  {/* No header over an empty table — that reads as a rendering
                      failure rather than as "there is nothing here". */}
                  {columns.length === 0 && !loadingPage ? (
                    <EmptyBlocks
                      filtered={isFiltered}
                      onClearFilters={clearFilters}
                      onAdd={canContribute ? () => setAdding(true) : undefined}
                    />
                  ) : (
                    <>
                      <div className={`border-b px-2 py-2 text-label ${LIST_GRID}`}>
                        <span>Content</span>
                        <span>Title</span>
                        <span className="hidden sm:block">Author</span>
                        <span className="hidden sm:block">Added at</span>
                      </div>
                      {loadingPage && columns.length === 0
                        ? Array.from({ length: SKELETON_COUNT }).map((_, i) => (
                            <BlockSkeleton view={view} key={i} />
                          ))
                        : columns.map((column, i) => (
                            <ColumnComponent
                              column={column}
                              screenshot={screenshotFor(column)}
                              view={view}
                              author={handle}
                              onOpen={openBlock}
                              priority={i < EAGER_LIST_THUMBS}
                              reorderable={canReorder}
                              reorderActive={reorder.activeId === column.id}
                              reorderLifted={reorder.lifted}
                              onReorderPointerDown={reorder.onHandlePointerDown}
                              onReorderKeyDown={reorder.onHandleKeyDown}
                              onReorderBlur={reorder.onHandleBlur}
                              key={column.id}
                            />
                          ))}
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="grid items-start gap-4 grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
                {canContribute ? (
                  <ColumnInput
                    user={user}
                    columns={columns}
                    setColumns={setColumns}
                    channel={channel}
                    onBlockAdded={handleBlockAdded}
                    uploader={uploader}
                    onScreenshotStart={beginCapture}
                    onScreenshotReady={refreshScreenshot}
                  />
                ) : null}
                {loadingPage && columns.length === 0
                  ? Array.from({ length: SKELETON_COUNT }).map((_, i) => (
                      <BlockSkeleton view={view} key={i} />
                    ))
                  : columns.map((column, i) => (
                      <ColumnComponent
                        column={column}
                        screenshot={screenshotFor(column)}
                        view={view}
                        onOpen={openBlock}
                        // The add-block tile takes the first cell when it's there,
                        // pushing one block out of the top row.
                        priority={i < EAGER_GRID_THUMBS - (canContribute ? 1 : 0)}
                        reorderable={canReorder}
                        reorderActive={reorder.activeId === column.id}
                        reorderLifted={reorder.lifted}
                        onReorderPointerDown={reorder.onHandlePointerDown}
                        onReorderKeyDown={reorder.onHandleKeyDown}
                        onReorderBlur={reorder.onHandleBlur}
                        key={column.id}
                      />
                    ))}
              </div>
            )}
            {/* In grid view an empty channel is the input tile alone, which is
                already the way to add the first block. A filter that matched
                nothing still says so, spaced off the tile by the grid's gap. */}
            {view === "grid" &&
            columns.length === 0 &&
            !loadingPage &&
            !(canContribute && channelEmpty) ? (
              <EmptyBlocks
                filtered={isFiltered}
                onClearFilters={clearFilters}
                className={canContribute ? "mt-4" : undefined}
              />
            ) : null}
          </div>
          {/* Infinite-scroll sentinel + load-more spinner. */}
          <div ref={sentinelRef} className="h-1" />
          {loadingMore ? (
            <div className="w-full flex justify-center py-4">
              <GradientSpin cellSize={4} pattern="arrow-down" />
            </div>
          ) : null}
        </>
      )}

      <BlockModal
        column={openColumn}
        open={openId != null}
        onOpenChange={(o) => {
          if (!o) setOpenId(null);
        }}
        isOwner={isOwner}
        canEdit={isOwner || (!!user && openColumn?.created_by === user.id)}
        isAdmin={isAdmin && !channel.private}
        canShare={isOwner && channel.private}
        handle={handle}
        viewerId={user?.id ?? null}
        setColumns={setColumns}
        channels={channels}
        screenshot={openColumn ? screenshotFor(openColumn) : undefined}
        onPrev={() => navigate(-1)}
        onNext={() => navigate(1)}
        hasPrev={hasPrev}
        hasNext={hasNext}
        onHtmlSaved={handleHtmlSaved}
      />

      {/* Add-block modal (table view). handleBlockAdded closes it on success. */}
      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Add block</DialogTitle>
          </DialogHeader>
          <ColumnInput
            user={user}
            columns={columns}
            setColumns={setColumns}
            channel={channel}
            onBlockAdded={handleBlockAdded}
            uploader={uploader}
            onScreenshotStart={beginCapture}
            onScreenshotReady={refreshScreenshot}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
