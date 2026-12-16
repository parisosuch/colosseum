"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowDownUpIcon, ListFilterIcon, SearchIcon } from "lucide-react";

import type { ColumnFilter } from "@/lib/colosseum/column";
import { SAVED_SORT_LABELS, savedHref, type SavedQuery, type SavedSort } from "@/lib/saved-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

// The same options, in the same order and words, as the channel board's type
// menu (components/channel-controls.tsx), since both filter through
// COLUMN_FILTER_TYPES.
const TYPE_LABELS: Record<ColumnFilter, string> = {
  all: "All types",
  url: "Links",
  text: "Text",
  image: "Images",
  video: "Video",
  pdf: "PDFs",
  channel: "Channels",
};

// Search, type and sort for the Saved page, built from the channel board's
// controls. The URL is the state: each change replaces it and the server page
// re-reads the list, so paging, reloads and shared links all see one query.
// Search waits 300ms after the last keystroke, like the board's.
export function SavedControls({ query }: { query: SavedQuery }) {
  const router = useRouter();
  const [, startTransition] = useTransition();
  const [search, setSearch] = useState(query.q);

  // Back, Forward, or the empty state's reset change the URL under the input.
  const lastQ = useRef(query.q);
  useEffect(() => {
    if (query.q !== lastQ.current) {
      lastQ.current = query.q;
      setSearch(query.q);
    }
  }, [query.q]);

  const go = (next: Partial<SavedQuery>) => {
    const href = savedHref({ ...query, ...next });
    startTransition(() => router.replace(href, { scroll: false }));
  };

  useEffect(() => {
    if (search.trim() === query.q.trim()) return;
    const t = setTimeout(() => {
      lastQ.current = search;
      go({ q: search });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `go` reads only `query`, whose fields are listed.
  }, [search, query.q, query.type, query.sort]);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative w-full sm:w-64">
        <SearchIcon className="pointer-events-none absolute start-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search saved blocks"
          aria-label="Search saved blocks"
          className="ps-8"
        />
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">
            <ListFilterIcon />
            {TYPE_LABELS[query.type]}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup
            value={query.type}
            onValueChange={(value) => go({ type: value as ColumnFilter })}
          >
            {(Object.keys(TYPE_LABELS) as ColumnFilter[]).map((value) => (
              <DropdownMenuRadioItem key={value} value={value}>
                {TYPE_LABELS[value]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm">
            <ArrowDownUpIcon />
            {SAVED_SORT_LABELS[query.sort]}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup
            value={query.sort}
            onValueChange={(value) => go({ sort: value as SavedSort })}
          >
            {(Object.keys(SAVED_SORT_LABELS) as SavedSort[]).map((value) => (
              <DropdownMenuRadioItem key={value} value={value}>
                {SAVED_SORT_LABELS[value]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
