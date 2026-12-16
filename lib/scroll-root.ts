// The page doesn't scroll the window. app/layout.tsx scrolls its own
// [data-scroll-root] div, and an IntersectionObserver rooted at the viewport
// clips its target to that div before applying its rootMargin, so a margin
// there buys nothing: the target only counts once it is actually on screen.
// Every observer that wants a lead (the load-more sentinels, the card-media
// gate) roots itself at the scroll container this finds.

// The layout's scroll container. The same attribute the channel page uses to
// save and restore scroll around the canvas.
export const SCROLL_ROOT_SELECTOR = "[data-scroll-root]";

// The scroll container `el` scrolls inside, or null to fall back to the
// viewport (a page rendered outside the app shell).
export function scrollRootFor(el: Pick<Element, "closest">): Element | null {
  return el.closest(SCROLL_ROOT_SELECTOR);
}
