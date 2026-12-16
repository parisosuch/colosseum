"use client";

import { useEffect, useRef } from "react";

import { observeSentinel } from "@/components/load-more-sentinel";

// Infinite-scroll trigger: hang the returned ref on a sentinel below the list
// and `onNear` runs as the sentinel comes within LOAD_MORE_MARGIN_PX of the
// bottom of the layout's scroll container. The observer is rooted at that
// container (see components/load-more-sentinel.ts), which is what lets the
// margin start a page before the sentinel is on screen.
//
// `onNear` is read through a ref, so the observer always calls the latest one
// without being rebuilt every render. The observer is rebuilt when `enabled`
// or `resetKey` changes; a fresh observer reports the sentinel's current
// state, so changing `resetKey` after a page lands re-checks a sentinel that
// is still within the margin. While `enabled` is false there is no observer.
export function useLoadMore<T extends Element = HTMLDivElement>(
  onNear: () => void,
  { enabled = true, resetKey }: { enabled?: boolean; resetKey?: unknown } = {},
) {
  const sentinelRef = useRef<T | null>(null);
  const onNearRef = useRef(onNear);
  onNearRef.current = onNear;

  useEffect(() => {
    const el = sentinelRef.current;
    if (!enabled || !el || typeof IntersectionObserver === "undefined") return;
    return observeSentinel(
      el,
      () => onNearRef.current(),
      (callback, options) => new IntersectionObserver(callback, options),
    );
  }, [enabled, resetKey]);

  return sentinelRef;
}
