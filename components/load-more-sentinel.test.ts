import { expect, test } from "bun:test";

import {
  LOAD_MORE_MARGIN_PX,
  SCROLL_ROOT_SELECTOR,
  observeSentinel,
  scrollRootFor,
  type LoadMoreEntry,
  type LoadMoreObserverFactory,
} from "./load-more-sentinel";

// A stand-in element: `closest` answers the scroll-root selector with `root`
// and anything else with null, which is all the module asks of it.
function element(root: Element | null): Element {
  return {
    closest: (selector: string) => (selector === SCROLL_ROOT_SELECTOR ? root : null),
  } as unknown as Element;
}

// A fake IntersectionObserver: records its options and targets, and lets the
// test deliver entries.
function fakeFactory() {
  const made: {
    options: { root: Element | null; rootMargin: string };
    observed: Element[];
    disconnected: boolean;
    fire: (entries: LoadMoreEntry[]) => void;
  }[] = [];
  const factory: LoadMoreObserverFactory = (callback, options) => {
    const record = { options, observed: [] as Element[], disconnected: false, fire: callback };
    made.push(record);
    return {
      observe: (target) => record.observed.push(target),
      disconnect: () => {
        record.disconnected = true;
      },
    };
  };
  return { factory, made };
}

test("scrollRootFor finds the layout scroll container", () => {
  const root = {} as Element;
  expect(scrollRootFor(element(root))).toBe(root);
});

test("scrollRootFor falls back to the viewport outside the app shell", () => {
  expect(scrollRootFor(element(null))).toBeNull();
});

test("the observer is rooted at the scroll container with the load-more margin", () => {
  const root = {} as Element;
  const sentinel = element(root);
  const { factory, made } = fakeFactory();

  observeSentinel(sentinel, () => {}, factory);

  expect(made).toHaveLength(1);
  expect(made[0].options.root).toBe(root);
  expect(made[0].options.rootMargin).toBe(`${LOAD_MORE_MARGIN_PX}px 0px`);
  expect(made[0].observed).toEqual([sentinel]);
});

test("onNear runs only when the sentinel comes into range", () => {
  const { factory, made } = fakeFactory();
  let calls = 0;
  observeSentinel(element(null), () => calls++, factory);

  made[0].fire([{ isIntersecting: false }]);
  expect(calls).toBe(0);
  made[0].fire([{ isIntersecting: true }]);
  expect(calls).toBe(1);
});

test("a batch is judged by its latest entry", () => {
  const { factory, made } = fakeFactory();
  let calls = 0;
  observeSentinel(element(null), () => calls++, factory);

  // In range and back out between frames: nothing to load.
  made[0].fire([{ isIntersecting: true }, { isIntersecting: false }]);
  expect(calls).toBe(0);
  made[0].fire([{ isIntersecting: false }, { isIntersecting: true }]);
  expect(calls).toBe(1);
  made[0].fire([]);
  expect(calls).toBe(1);
});

test("the returned cleanup disconnects the observer", () => {
  const { factory, made } = fakeFactory();
  const stop = observeSentinel(element(null), () => {}, factory, 100);

  expect(made[0].options.rootMargin).toBe("100px 0px");
  expect(made[0].disconnected).toBe(false);
  stop();
  expect(made[0].disconnected).toBe(true);
});
