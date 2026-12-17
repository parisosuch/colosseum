"use client";

import { useSyncExternalStore } from "react";

// Phones and touch-first devices: the canvas is view-only there, and HTML
// blocks can be read but not edited. A code editor needs a keyboard and room.
export const VIEW_ONLY_QUERY = "(max-width: 639.98px), (pointer: coarse)";

// Whether a media query matches, kept live. False during server render.
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}
