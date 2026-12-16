// Observer wiring for the infinite-scroll sentinels (Explore, the channel
// board, a profile's channels, notifications). React-free, with the observer
// constructor passed in, so it unit-tests as a plain module; the hook that
// binds it to a sentinel lives in components/use-load-more.ts.
//
// The observer is rooted at the layout's scroll container rather than the
// viewport; lib/scroll-root.ts says why a viewport root ignores the margin.

import { scrollRootFor } from "@/lib/scroll-root";

// How far below the visible area the sentinel starts the next page. Roughly a
// screen of lead at desktop sizes, so a page is usually in before the reader
// reaches the end of the last one.
export const LOAD_MORE_MARGIN_PX = 600;

export type LoadMoreEntry = { isIntersecting: boolean };

export type LoadMoreObserver = {
  observe(target: Element): void;
  disconnect(): void;
};

export type LoadMoreObserverFactory = (
  callback: (entries: LoadMoreEntry[]) => void,
  options: { root: Element | null; rootMargin: string },
) => LoadMoreObserver;

// Calls `onNear` whenever `sentinel` comes within the margin of the visible
// part of its scroll container. Returns the disconnect, so an effect can hand
// it straight back as its cleanup.
export function observeSentinel(
  sentinel: Element,
  onNear: () => void,
  factory: LoadMoreObserverFactory,
  marginPx: number = LOAD_MORE_MARGIN_PX,
): () => void {
  const observer = factory(
    (entries) => {
      // One target, but a batch can hold more than one entry for it when it
      // crosses the edge and back between frames; the latest one is current.
      if (entries[entries.length - 1]?.isIntersecting) onNear();
    },
    { root: scrollRootFor(sentinel), rootMargin: `${marginPx}px 0px` },
  );
  observer.observe(sentinel);
  return () => observer.disconnect();
}
