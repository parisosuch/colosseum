import type { Column } from "@/lib/colosseum/column";

// Which row of the shared `screenshot` cache holds a block's card picture.
//
// A url block's capture is shared per URL, so the URL is the key. An html block
// is captured from its own source, so its key is the block itself. The prefix
// can't collide with a url block, whose URL always has an http(s) scheme.
//
// Every board, list and page that batches screenshot lookups goes through this,
// so an html block's capture lands, polls and renders exactly like a link's.
export function htmlPreviewKey(blockId: number): string {
  return `html-block:${blockId}`;
}

// Takes a Column or a raw row (whose `url` is null rather than undefined).
type Keyed = Pick<Column, "id" | "type"> & { url?: string | null };

export function previewKey(column: Keyed): string | null {
  if (column.type === "url") return column.url ?? null;
  if (column.type === "html") return htmlPreviewKey(column.id);
  return null;
}

// The keys of the blocks in `columns` that have a screenshot to look up.
export function previewKeys(columns: Keyed[]): string[] {
  const keys: string[] = [];
  for (const c of columns) {
    const key = previewKey(c);
    if (key) keys.push(key);
  }
  return keys;
}
