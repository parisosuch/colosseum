// Observer wiring for the infinite-scroll sentinels (Explore, the channel
// board, a profile's channels, notifications). React-free, with the observer
// constructor passed in, so it unit-tests as a plain module; the hook that
// binds it to a sentinel lives in components/use-load-more.ts.
//
// The page doesn't scroll the window. app/layout.tsx scrolls its own
// [data-scroll-root] div, and an observer rooted at the viewport clips the
// sentinel to that div before applying its rootMargin, so a margin there buys
// nothing: the sentinel only counts once it is actually on screen. Rooting the
// observer at the scroll container is what makes the margin a real lead.

// How far below the visible area the sentinel starts the next page. Roughly a
// screen of lead at desktop sizes, so a page is usually in before the reader
// reaches the end of the last one.
export const LOAD_MORE_MARGIN_PX = 600;

// The layout's scroll container. The same attribute the channel page uses to
// save and restore scroll around the canvas.
export const SCROLL_ROOT_SELECTOR = "[data-scroll-root]";

// The scroll container `el` scrolls inside, or null to fall back to the
// viewport (a page rendered outside the app shell).
export function scrollRootFor(el: Pick<Element, "closest">): Element | null {
  return el.closest(SCROLL_ROOT_SELECTOR);
}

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
