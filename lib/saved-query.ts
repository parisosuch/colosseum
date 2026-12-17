// The Saved page's controls as URL query: `?q=&type=&sort=`. Defaults are left
// out, so the unfiltered page keeps its bare URL. Pure and free of server-only
// imports so the client toolbar and the server page parse it the same way.

import type { ColumnFilter } from "@/lib/colosseum/column";

// Date saved (newest is the page's default), date the block was added to
// Colosseum, or title.
export type SavedSort =
  | "saved_newest"
  | "saved_oldest"
  | "added_newest"
  | "added_oldest"
  | "title_az";

export type SavedQuery = {
  q: string;
  type: ColumnFilter;
  sort: SavedSort;
};

export const DEFAULT_SAVED_QUERY: SavedQuery = { q: "", type: "all", sort: "saved_newest" };

// Key order is menu order.
export const SAVED_SORT_LABELS: Record<SavedSort, string> = {
  saved_newest: "Saved, newest",
  saved_oldest: "Saved, oldest",
  added_newest: "Added, newest",
  added_oldest: "Added, oldest",
  title_az: "Title A–Z",
};

const SORTS = Object.keys(SAVED_SORT_LABELS) as SavedSort[];
const TYPES: readonly ColumnFilter[] = ["all", "url", "text", "image", "video", "pdf", "channel"];

// A search longer than this is a pasted paragraph, not a search.
const MAX_Q = 200;

type ParamSource =
  | URLSearchParams
  | Record<string, string | string[] | undefined>
  | null
  | undefined;

function read(source: ParamSource, key: string): string | undefined {
  if (!source) return undefined;
  if (source instanceof URLSearchParams) return source.get(key) ?? undefined;
  const v = source[key];
  return Array.isArray(v) ? v[0] : v;
}

function pick<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

// Anything unknown falls back to the default: these come from a URL anyone can
// edit, and from a server action's arguments.
export function parseSavedQuery(source: ParamSource): SavedQuery {
  return {
    q: (read(source, "q") ?? "").slice(0, MAX_Q),
    type: pick(read(source, "type"), TYPES, DEFAULT_SAVED_QUERY.type),
    sort: pick(read(source, "sort"), SORTS, DEFAULT_SAVED_QUERY.sort),
  };
}

export function isDefaultSavedQuery(query: SavedQuery): boolean {
  return query.q.trim() === "" && query.type === "all" && query.sort === DEFAULT_SAVED_QUERY.sort;
}

// `/saved` plus the non-default parts of `query`, in a fixed key order so equal
// states give equal URLs.
export function savedHref(query: SavedQuery): string {
  const params = new URLSearchParams();
  const q = query.q.trim();
  if (q) params.set("q", q);
  if (query.type !== "all") params.set("type", query.type);
  if (query.sort !== DEFAULT_SAVED_QUERY.sort) params.set("sort", query.sort);
  const qs = params.toString();
  return qs ? `/saved?${qs}` : "/saved";
}
