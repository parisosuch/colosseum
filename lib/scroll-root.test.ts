import { expect, test } from "bun:test";

import { SCROLL_ROOT_SELECTOR, scrollRootFor } from "./scroll-root";

// A stand-in element: `closest` answers the scroll-root selector with `root`
// and anything else with null, which is all the module asks of it.
function element(root: Element | null): Element {
  return {
    closest: (selector: string) => (selector === SCROLL_ROOT_SELECTOR ? root : null),
  } as unknown as Element;
}

test("scrollRootFor finds the layout scroll container", () => {
  const root = {} as Element;
  expect(scrollRootFor(element(root))).toBe(root);
});

test("scrollRootFor falls back to the viewport outside the app shell", () => {
  expect(scrollRootFor(element(null))).toBeNull();
});
