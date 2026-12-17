import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { db } from "@/lib/db";
import { channel, channelMember, column, owner, screenshot } from "@/lib/db/schema";
import { positionBetween, positionsAfter } from "@/lib/fractional-index";
import { renderMarkdown } from "@/lib/markdown";
import { publishRealtime } from "@/lib/realtime/events";
import { sanitizeSearch, SEARCH_LIMIT } from "@/lib/utils";
import { createMedia, deleteMediaByUrl, getMedia, mediaIdFromUrl } from "./blob";
import { deleteTweetIfUnreferenced } from "./tweet";
import { SIGNED_OUT, viewerOwnerIds, type ViewerScope } from "./viewer";
import { tweetIdFromUrl } from "@/lib/utils";
import { htmlPreviewKey } from "@/lib/block-preview";
import { HTML_BLOCK_MAX_BYTES, htmlSourceTooLarge } from "@/lib/html-block";

export type Column = {
  id: number;
  created_at: string;
  type:
    | "url"
    | "text"
    | "image"
    | "channel"
    | "pdf"
    | "video"
    | "tweet"
    | "youtube"
    | "youtube_channel"
    | "spotify"
    | "github"
    | "instagram"
    | "html";
  title?: string;
  description?: string;
  url?: string;
  text?: string;
  // A `text` block's markdown rendered to sanitized HTML, filled by toColumn so
  // every block carries it however it was fetched (first page, load-more,
  // just-created). Clients render this instead of parsing the markdown
  // themselves, which keeps `marked` and `sanitize-html` out of the browser and
  // makes the server the only place HTML is ever produced.
  //
  // Absent on the fetch paths that pass `{ html: false }` — the export and the
  // REST/MCP reads, which return the markdown source and never render it. Every
  // path that puts a block in front of a viewer takes the default and gets it.
  html?: string;
  // Media URL of the uploaded blob for `image` columns, and reused for `pdf`
  // columns (the stored file is a PDF, served by /api/media with its own mime).
  image?: string;
  created_by: string;
  // The creator's handle, resolved from `created_by`. Filled by withCreators
  // (getChannelColumns, getColumn); absent on unenriched fetch paths.
  created_by_handle?: string;
  channel_id: number;
  // Set for `channel` columns: the channel this column links to.
  linked_channel_id?: number;
  // Resolved display info for a `channel` column's linked channel (title,
  // description, owner handle for the link target, block count). Filled by
  // getChannelColumns.
  linked_channel?: { title: string; description?: string; handle: string; count: number };
  tags: string[];
};

type ColumnRow = typeof column.$inferSelect;

// Per-call rendering options for the row → Column conversion.
export type ColumnRender = {
  // Render a `text` block's markdown into `html`. Defaults to true, so a block
  // carries its HTML however it was fetched. Pass false only where the result
  // is known never to be rendered — the channel export and the REST/MCP reads,
  // which hand back the markdown source — since the render is pure CPU there
  // and doubles a text block's payload on the way out.
  //
  // The same switch decides whether an `html` block carries its source in
  // `text`. A viewer never needs it: cards draw the captured screenshot and
  // every live view loads the source from /api/html/<id> in a sandboxed frame.
  // So the default leaves it out, which keeps up to 1 MB per block out of
  // board and list payloads, and the source-returning reads (`html: false`)
  // keep it.
  html?: boolean;
};

// The single row → Column conversion. Every fetch, insert and update path in the
// data layer goes through it, which is why the rendered markdown is produced
// here: a Column's `html` can never be stale, and can only be missing where a
// caller explicitly opted out of rendering it.
export function toColumn(row: ColumnRow, render: ColumnRender = {}): Column {
  return {
    id: row.id,
    created_at: row.created_at.toISOString(),
    type: row.type,
    title: row.title ?? undefined,
    description: row.description ?? undefined,
    url: row.url ?? undefined,
    text: row.type === "html" && render.html !== false ? undefined : (row.text ?? undefined),
    html:
      render.html !== false && row.type === "text" && row.text
        ? renderMarkdown(row.text)
        : undefined,
    image: row.image ?? undefined,
    created_by: row.created_by,
    channel_id: row.channel_id,
    linked_channel_id: row.linked_channel_id ?? undefined,
    tags: row.tags,
  };
}

// Resolve display info for `channel` columns: the linked channel's title, its
// owner's handle (the link target is /handle/id), and its block count. Batched
// so a board with several channel columns still runs two queries, not 2N.
// `viewer` (SIGNED_OUT when there is no session) gates privacy: privacy is
// re-checked live here, not just at link creation, so a linked channel that has
// since gone private resolves no display data for anyone but its owner — the
// column then renders as a removed link.
export async function withLinkedChannels(cols: Column[], viewer: ViewerScope): Promise<Column[]> {
  const ownerIds = viewerOwnerIds(viewer);
  const linkedIds = [
    ...new Set(cols.map((c) => c.linked_channel_id).filter((id): id is number => id != null)),
  ];
  if (linkedIds.length === 0) return cols;

  const [meta, counts] = await Promise.all([
    db
      .select({
        id: channel.id,
        title: channel.title,
        description: channel.description,
        handle: owner.handle,
      })
      .from(channel)
      .innerJoin(owner, eq(owner.id, channel.owned_by))
      .where(
        and(
          inArray(channel.id, linkedIds),
          or(
            ne(channel.access, "private"),
            ownerIds.length > 0 ? inArray(channel.owned_by, ownerIds) : undefined,
          ),
        ),
      ),
    db
      .select({ channel_id: column.channel_id, n: sql<number>`count(*)::int` })
      .from(column)
      .where(inArray(column.channel_id, linkedIds))
      .groupBy(column.channel_id),
  ]);

  const metaById = new Map(meta.map((m) => [m.id, m]));
  const countById = new Map(counts.map((c) => [c.channel_id, c.n]));

  return cols.map((c) => {
    if (c.linked_channel_id == null) return c;
    const m = metaById.get(c.linked_channel_id);
    if (!m) return c;
    return {
      ...c,
      linked_channel: {
        title: m.title,
        description: m.description ?? undefined,
        handle: m.handle,
        count: countById.get(m.id) ?? 0,
      },
    };
  });
}

// Resolve each block's creator handle from `created_by`. Batched so a board of
// N blocks runs one extra query, not N. A block whose creator has no profile
// (or was deleted) simply keeps `created_by_handle` undefined.
export async function withCreators(cols: Column[]): Promise<Column[]> {
  const ids = [...new Set(cols.map((c) => c.created_by))];
  if (ids.length === 0) return cols;
  const rows = await db
    .select({ user_id: owner.user_id, handle: owner.handle })
    .from(owner)
    .where(inArray(owner.user_id, ids));
  const handleById = new Map(rows.map((r) => [r.user_id, r.handle]));
  return cols.map((c) => ({ ...c, created_by_handle: handleById.get(c.created_by) }));
}

// Fetch a single block by id. Returns null when it doesn't exist. Visibility is
// NOT enforced here — callers authorize via the block's channel first.
export async function getColumn(
  column_id: number,
  render: ColumnRender = {},
): Promise<Column | null> {
  // A non-numeric route param (e.g. parseInt("foo") → NaN) is never a real id;
  // treat it as not-found instead of letting Postgres reject NaN for a bigint.
  if (!Number.isFinite(column_id)) {
    return null;
  }
  const [row] = await db.select().from(column).where(eq(column.id, column_id)).limit(1);
  if (!row) return null;
  const [enriched] = await withCreators([toColumn(row, render)]);
  return enriched;
}

// "manual" is the hand-arranged order held in `column.position`; the other four
// are derived from the row's own content and ignore it. Only manual can be
// dragged into — reordering under "Title A–Z" would be undone by the next read.
export type ColumnSort = "manual" | "newest" | "oldest" | "title_az" | "title_za";
export type ColumnFilter = "all" | "url" | "text" | "image" | "video" | "pdf" | "channel";

// Which stored types each filter option keeps. A pasted URL is classified into
// one of eight kinds at add time (urlBlockKind), so "url" has to match all of
// them: matching the `url` type alone hides a channel of YouTube links behind
// its own filter. The five remaining options cover the rest of the enum, so
// every block a channel can hold is reachable from some option.
export const COLUMN_FILTER_TYPES: Record<Exclude<ColumnFilter, "all">, Column["type"][]> = {
  url: ["url", "tweet", "youtube", "youtube_channel", "spotify", "github", "instagram"],
  text: ["text"],
  image: ["image"],
  video: ["video"],
  pdf: ["pdf"],
  channel: ["channel"],
};

// The WHERE clause behind every channel-scoped block read: the channel itself,
// the type filter, and the search term. Shared by the list, the count and the
// neighbour lookup so a filtered board, its result count and its arrows can
// never disagree about which blocks are in play.
export function columnFilters(channel_id: number, query: ColumnQuery): SQL[] {
  return [eq(column.channel_id, channel_id), ...columnMatchFilters(query)];
}

// The type filter and the search term on their own, for block lists that span
// channels (the Saved page) and need the board's matching rules exactly.
export function columnMatchFilters(query: Pick<ColumnQuery, "search" | "type">): SQL[] {
  const { search, type = "all" } = query;
  const filters: SQL[] = [];

  if (type !== "all") {
    filters.push(inArray(column.type, COLUMN_FILTER_TYPES[type]));
  }

  const term = search ? sanitizeSearch(search) : "";
  if (term) {
    const pattern = `%${term}%`;
    const tag = term.replace(/["\\]/g, "");
    filters.push(
      or(
        ilike(column.title, pattern),
        ilike(column.description, pattern),
        ilike(column.text, pattern),
        ilike(column.url, pattern),
        sql`${column.tags} @> ARRAY[${tag}]::text[]`,
      )!,
    );
  }

  return filters;
}

// The ORDER BY for a sort mode. `id` breaks ties so the order is total: blocks
// added in the same second, or sharing a title, would otherwise be free to swap
// places between two queries — which paging, and the neighbour lookup below
// (two statements ranking the same rows), both read as blocks skipped or shown
// twice.
function columnOrder(sort: ColumnSort): SQL[] {
  switch (sort) {
    case "manual":
      // `nulls last` keeps a channel nobody has arranged yet readable rather
      // than empty: unplaced blocks fall to the end of the positioned ones, and
      // the id tiebreak is descending so an entirely unplaced channel shows
      // newest-first — the same arrangement the default sort would have given
      // it, which is what makes switching to manual look like nothing happened.
      return [sql`${column.position} asc nulls last`, desc(column.id)];
    case "oldest":
      return [asc(column.created_at), asc(column.id)];
    case "title_az":
      return [sql`${column.title} asc nulls last`, asc(column.id)];
    case "title_za":
      return [sql`${column.title} desc nulls last`, asc(column.id)];
    default:
      return [desc(column.created_at), desc(column.id)];
  }
}

// Options for querying a channel's blocks. Every channel-page control feeds the
// same query so search, type-filter, ordering and paging compose server-side
// (rather than filtering a fully-loaded list on the client).
export type ColumnQuery = {
  // Case-insensitive substring matched against title/description/text/url.
  search?: string;
  // Which group of block types to keep (see COLUMN_FILTER_TYPES); "all" (the
  // default) applies no type filter.
  type?: ColumnFilter;
  // Result ordering; defaults to "newest".
  sort?: ColumnSort;
  // Page size. Omit for all rows (used by exports and the profile preview).
  limit?: number;
  // Row offset for paged load-more; used together with `limit`.
  offset?: number;
  // Render text blocks' markdown into `html` (see ColumnRender). Defaults to
  // true; the export and the REST/MCP list pass false. An unbounded read of a
  // channel full of long text blocks is the most expensive shape this query
  // has, and those callers hand back the markdown source instead.
  html?: boolean;
};

// Callers must authorize the channel's visibility before calling this (see the
// channel page and authorizeChannelRead); it returns every block in the channel.
export async function getChannelColumns(
  channel_id: number,
  query: ColumnQuery = {},
  viewer: ViewerScope = SIGNED_OUT,
): Promise<Column[]> {
  const { sort = "newest", limit, offset = 0, html } = query;

  const rows = await db
    .select()
    .from(column)
    .where(and(...columnFilters(channel_id, query)))
    .orderBy(...columnOrder(sort))
    .limit(limit ?? Number.MAX_SAFE_INTEGER)
    .offset(offset);

  return withCreators(
    await withLinkedChannels(
      rows.map((row) => toColumn(row, { html })),
      viewer,
    ),
  );
}

// The blocks either side of `column_id` in the channel's current ordering.
// Resolved against the whole channel rather than a loaded page, which is what a
// `?block=` deep link needs: the linked block can be older than the board's
// first page, and its neighbours can't be found in a list that doesn't contain
// it. Either side is null at the ends of the channel, or when the block isn't
// in the filtered set at all.
//
// `query`'s `limit`/`offset` are ignored — the whole channel is what's being
// ranked — but its search/type/sort are honoured, so stepping through a
// filtered board follows the same order the grid shows. Ranking the channel to
// find one row is why this runs only when the board can't answer from what it
// has loaded, which is a deep link and its onward steps.
export async function getChannelColumnNeighbours(
  channel_id: number,
  column_id: number,
  query: ColumnQuery = {},
  viewer: ViewerScope = SIGNED_OUT,
): Promise<{ prev: Column | null; next: Column | null }> {
  const none = { prev: null, next: null };
  if (!Number.isFinite(column_id)) return none;

  const ranked = db
    .select({
      ...getTableColumns(column),
      // ::int like the count queries: postgres.js hands back a bigint as a
      // string, and the ranks are compared and offset in JS below.
      rn: sql<number>`(row_number() over (order by ${sql.join(columnOrder(query.sort ?? "newest"), sql`, `)}))::int`.as(
        "rn",
      ),
    })
    .from(column)
    .where(and(...columnFilters(channel_id, query)))
    .as("ranked");

  const [target] = await db
    .select({ rn: ranked.rn })
    .from(ranked)
    .where(eq(ranked.id, column_id))
    .limit(1);
  if (!target) return none;

  const rows = await db
    .select()
    .from(ranked)
    .where(inArray(ranked.rn, [target.rn - 1, target.rn + 1]));
  if (rows.length === 0) return none;

  const enriched = await withCreators(
    await withLinkedChannels(
      rows.map((row) => toColumn(row, { html: query.html })),
      viewer,
    ),
  );
  const byRank = new Map(enriched.map((c, i) => [rows[i].rn, c]));
  return { prev: byRank.get(target.rn - 1) ?? null, next: byRank.get(target.rn + 1) ?? null };
}

// The `perChannel` newest blocks for each of `channelIds`, as one windowed query
// rather than a query per channel. Backs the profile grid previews, which show a
// handful of channels each with its first few blocks. Returns a map keyed by
// channel id (a channel with no blocks is simply absent); each list is
// newest-first. Channel-link blocks are enriched once across all channels.
export async function getTopColumnsByChannel(
  channelIds: number[],
  perChannel: number,
  viewer: ViewerScope = SIGNED_OUT,
): Promise<Map<number, Column[]>> {
  const byChannel = new Map<number, Column[]>();
  if (channelIds.length === 0) return byChannel;

  const ranked = db
    .select({
      ...getTableColumns(column),
      rn: sql<number>`row_number() over (partition by ${column.channel_id} order by ${column.created_at} desc)`.as(
        "rn",
      ),
    })
    .from(column)
    .where(inArray(column.channel_id, channelIds))
    .as("ranked");

  const rows = await db
    .select()
    .from(ranked)
    .where(lte(ranked.rn, perChannel))
    .orderBy(ranked.channel_id, ranked.rn);

  const enriched = await withLinkedChannels(
    rows.map((r) => toColumn(r)),
    viewer,
  );
  for (const col of enriched) {
    const list = byChannel.get(col.channel_id);
    if (list) list.push(col);
    else byChannel.set(col.channel_id, [col]);
  }
  return byChannel;
}

// A block search hit, carrying the owning channel's handle so callers can build
// the `/{handle}/{channel_id}/{id}` link without a second lookup.
export type ColumnSearchResult = Column & { handle: string };

// Blocks whose title/description/text/url or a tag match `query`, across
// everyone: every block in a public channel plus those in the viewer's own
// channels (including private ones). Used by the nav search box, so capped to a
// handful of results. Returns [] for an empty/whitespace-only query.
export async function searchColumns(
  viewer: ViewerScope,
  query: string,
  limit = SEARCH_LIMIT,
): Promise<ColumnSearchResult[]> {
  const term = sanitizeSearch(query);
  if (!term) {
    return [];
  }
  const ownerIds = viewerOwnerIds(viewer);

  const pattern = `%${term}%`;
  const tag = term.replace(/["\\]/g, "");
  // Five fields match equally in the WHERE above, which is too flat to order
  // by: a block titled "ceramics" would sit below one that mentions ceramics
  // somewhere in its body. Rank by how deliberate the match is — a title, then
  // a tag someone applied, then the description, then body text, and last a URL,
  // where the term is usually an incidental substring of a long link. Newest
  // first inside a rank, which also keeps the `limit` below deterministic.
  const rank = sql<number>`case
    when ${column.title} ilike ${pattern} then 0
    when ${column.tags} @> ARRAY[${tag}]::text[] then 1
    when ${column.description} ilike ${pattern} then 2
    when ${column.text} ilike ${pattern} then 3
    else 4
  end`;
  const rows = await db
    .select({ col: column, handle: owner.handle })
    .from(column)
    .innerJoin(channel, eq(channel.id, column.channel_id))
    .innerJoin(owner, eq(owner.id, channel.owned_by))
    .where(
      and(
        or(
          ne(channel.access, "private"),
          ownerIds.length > 0 ? inArray(channel.owned_by, ownerIds) : undefined,
          viewer.userId
            ? sql`exists (select 1 from ${channelMember} where ${channelMember.channel_id} = ${channel.id} and ${channelMember.user_id} = ${viewer.userId})`
            : undefined,
        ),
        or(
          ilike(column.title, pattern),
          ilike(column.description, pattern),
          ilike(column.text, pattern),
          ilike(column.url, pattern),
          sql`${column.tags} @> ARRAY[${tag}]::text[]`,
        ),
      ),
    )
    .orderBy(rank, desc(column.created_at), desc(column.id))
    .limit(limit);
  return rows.map(({ col, handle }) => ({ ...toColumn(col), handle }));
}

// ---------------------------------------------------------------------------
// Manual order. `column.position` is a fractional index (lib/fractional-index.ts)
// scoped to a channel: keys are compared as plain text, so an ORDER BY needs no
// parsing and a drag rewrites exactly one row.
// ---------------------------------------------------------------------------

// The key that puts a new block at the top of its channel's manual order, which
// is where a newly added block belongs — manual starts out as newest-first, and
// Are.na-style boards grow from the front.
//
// Two blocks added at the same instant can read the same current head and mint
// the same key. Nothing breaks: the order stays total because every read breaks
// ties on `id`, and the next drag of either one splits them apart. A unique
// constraint would turn a harmless tie into a failed upload.
async function headPosition(channel_id: number): Promise<string> {
  const [first] = await db
    .select({ position: column.position })
    .from(column)
    .where(and(eq(column.channel_id, channel_id), isNotNull(column.position)))
    .orderBy(asc(column.position))
    .limit(1);
  return positionBetween(null, first?.position ?? null);
}

// The one insert every block-creating path goes through, so a block cannot be
// created without a place in its channel's order. The alternative — assigning
// positions lazily on the first drag — would mean a channel's arrangement
// depended on when someone first touched it.
async function insertColumn(values: typeof column.$inferInsert): Promise<ColumnRow> {
  const [row] = await db
    .insert(column)
    .values({ ...values, position: await headPosition(values.channel_id) })
    .returning();
  // Every way a block enters a channel but a move comes through here, so an
  // open canvas lists it in its unplaced-blocks sidebar.
  publishRealtime({ type: "block.added", channelId: row.channel_id, columnId: row.id });
  return row;
}

// Give every unplaced block in a channel a key, below whatever the channel
// already holds, in the order the default sort shows them (newest first). A
// no-op once the channel is fully placed, which is what makes it safe to call
// on the way into a reorder and again from the boot-time backfill.
//
// Rows that already have a key keep it. On an instance upgrading to this
// schema, the only rows with keys are ones inserted after the upgrade — all
// newer than the unplaced ones — so appending the rest beneath them reproduces
// the arrangement the channel already had.
export async function ensureChannelPositions(channel_id: number): Promise<number> {
  const unplaced = await db
    .select({ id: column.id })
    .from(column)
    .where(and(eq(column.channel_id, channel_id), isNull(column.position)))
    .orderBy(desc(column.created_at), desc(column.id));
  if (unplaced.length === 0) return 0;

  const [last] = await db
    .select({ position: column.position })
    .from(column)
    .where(and(eq(column.channel_id, channel_id), isNotNull(column.position)))
    .orderBy(desc(column.position))
    .limit(1);

  // One statement per row, sequentially. A channel is small enough that this is
  // cheap, and doing it row by row means an interrupted run leaves a partly
  // placed channel that the next call finishes rather than a half-applied
  // batch it has to reason about.
  const keys = positionsAfter(last?.position ?? null, unplaced.length);
  for (let i = 0; i < unplaced.length; i++) {
    await db.update(column).set({ position: keys[i] }).where(eq(column.id, unplaced[i].id));
  }
  return unplaced.length;
}

// Place a block directly after `after_id` in its channel's manual order, or at
// the head when that is null. Returns the moved block, or null when either the
// block or the anchor is gone or they aren't in the same channel — a stale
// board is a not-found, not an error. Authorization is the caller's job.
//
// The anchor is a block id rather than an index because an index only means
// something on the board that produced it. A board showing 50 of 400 blocks
// doesn't know what follows its last card, and by the time the request lands
// someone else may have added or moved one. Naming the block in front lets this
// resolve the block actually behind it, live, and mint a key between the two —
// so dropping a card at the bottom of a partly-loaded channel puts it after
// that card and before whatever really comes next, not at the end of the
// channel.
export async function reorderColumn(
  column_id: number,
  after_id: number | null,
): Promise<Column | null> {
  if (!Number.isFinite(column_id)) return null;
  if (after_id !== null && !Number.isFinite(after_id)) return null;

  const [row] = await db.select().from(column).where(eq(column.id, column_id)).limit(1);
  if (!row) return null;
  // Dropping a block onto itself is where it already is.
  if (after_id === column_id) return toColumn(row);

  // A key is only meaningful against other keys, so the channel has to be fully
  // placed before anything can be positioned relative to a neighbour. Free once
  // it is, which it will be after the first drag or the boot-time backfill.
  await ensureChannelPositions(row.channel_id);

  let previous: string | null = null;
  if (after_id !== null) {
    const [anchor] = await db
      .select({ channel_id: column.channel_id, position: column.position })
      .from(column)
      .where(eq(column.id, after_id))
      .limit(1);
    if (!anchor || anchor.channel_id !== row.channel_id || anchor.position === null) {
      return null;
    }
    previous = anchor.position;
  }

  // Whatever really sits after the anchor right now, the moved block excluded.
  // Strictly greater, so a duplicate key left by two simultaneous adds can't
  // produce an empty gap to split.
  const [following] = await db
    .select({ position: column.position })
    .from(column)
    .where(
      and(
        eq(column.channel_id, row.channel_id),
        ne(column.id, column_id),
        isNotNull(column.position),
        previous === null ? undefined : gt(column.position, previous),
      ),
    )
    .orderBy(asc(column.position))
    .limit(1);

  const [moved] = await db
    .update(column)
    .set({ position: positionBetween(previous, following?.position ?? null) })
    .where(eq(column.id, column_id))
    .returning();
  return moved ? toColumn(moved) : null;
}

export async function uploadURLColumn(input: {
  created_by: string;
  channel_id: number;
  text: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "url",
    url: input.text,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// A tweet block reuses the `url` field for the tweet's permalink; the persisted
// snapshot lives in the shared `tweet` table (keyed by the tweet id), captured
// before this runs. Renders as an embedded tweet from that snapshot.
export async function uploadTweetColumn(input: {
  created_by: string;
  channel_id: number;
  url: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "tweet",
    url: input.url,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// A YouTube block reuses the `url` field for the video's watch URL, with the
// video's title stored as the block title. Nothing else is persisted — the
// embed renders live from YouTube (per issue, snapshotting video would be too
// costly), so there's no capture step and no GC.
export async function uploadYouTubeColumn(input: {
  created_by: string;
  channel_id: number;
  url: string;
  title?: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "youtube",
    url: input.url,
    title: input.title,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// A YouTube channel block. There's no embeddable player for a channel, so this
// stores what a card needs: the channel URL, its name as the block title, its
// blurb as the description, and its avatar in `image` (ingested into our own
// storage, so the card doesn't break when YouTube rotates the URL).
export async function uploadYouTubeChannelColumn(input: {
  created_by: string;
  channel_id: number;
  url: string;
  title?: string;
  description?: string;
  image?: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "youtube_channel",
    url: input.url,
    title: input.title,
    description: input.description,
    image: input.image,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// A GitHub block stores what the card draws: the canonical github.com URL, the
// repo or account name as the title, its description/bio, and the owner avatar
// ingested into blob storage (so the card survives GitHub rotating the image
// URL, and the blob is GC'd with the block). `text` holds the primary language
// for a repo, which is the one extra field the card shows and the only place
// left to put it without a migration.
export async function uploadGitHubColumn(input: {
  created_by: string;
  channel_id: number;
  url: string;
  title: string;
  description?: string;
  image?: string;
  language?: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "github",
    url: input.url,
    title: input.title,
    description: input.description,
    image: input.image,
    text: input.language,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// An Instagram block stores what the card draws: the canonical instagram.com
// URL, the picture (a post's image, a reel's cover, an account's avatar)
// ingested into blob storage — Instagram's CDN URLs are signed and expire, so
// nothing else would still render a week later — plus the caption or bio as the
// description, and "@handle" (post) or the account name as the title. Whether
// it's a post or an account is read back off the URL, so no field records it.
export async function uploadInstagramColumn(input: {
  created_by: string;
  channel_id: number;
  url: string;
  title: string;
  description?: string;
  // Absent when Instagram refused the lookup; the card draws its mark instead.
  image?: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "instagram",
    url: input.url,
    title: input.title,
    description: input.description,
    image: input.image,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// A Spotify block reuses the `url` field for the open.spotify.com URL, storing
// the item's title as the block title and its cover-art URL in `image` (an
// external URL, like a link-image block — deleteMediaByUrl no-ops on it). The
// player renders live from Spotify's iframe; nothing else is captured.
export async function uploadSpotifyColumn(input: {
  created_by: string;
  channel_id: number;
  url: string;
  title?: string;
  image?: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "spotify",
    url: input.url,
    title: input.title,
    image: input.image,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

export async function uploadTextColumn(input: {
  created_by: string;
  channel_id: number;
  text: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "text",
    text: input.text,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

export async function uploadImageColumn(input: {
  created_by: string;
  channel_id: number;
  // Public URL of the already-uploaded storage object.
  image: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "image",
    image: input.image,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

export async function uploadPdfColumn(input: {
  created_by: string;
  channel_id: number;
  // Media URL of the already-uploaded PDF blob (reuses the `image` field).
  image: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "pdf",
    image: input.image,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

export async function uploadVideoColumn(input: {
  created_by: string;
  channel_id: number;
  // Media URL of the already-uploaded video blob (reuses the `image` field).
  image: string;
}): Promise<Column> {
  const row = await insertColumn({
    type: "video",
    image: input.image,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

export class HtmlBlockTooLargeError extends Error {
  constructor() {
    super(`HTML blocks can be at most ${HTML_BLOCK_MAX_BYTES / (1024 * 1024)} MB.`);
    this.name = "HtmlBlockTooLargeError";
  }
}

// An HTML block keeps its source in `text`, like a text block keeps markdown.
// It is only ever rendered by /api/html/<id> under the sandbox CSP, never
// inline in the app.
export async function uploadHtmlColumn(input: {
  created_by: string;
  channel_id: number;
  html: string;
  title?: string;
}): Promise<Column> {
  if (htmlSourceTooLarge(input.html)) throw new HtmlBlockTooLargeError();
  const row = await insertColumn({
    type: "html",
    text: input.html,
    title: input.title || null,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

// Recapture an html block's card picture, in the background, after a write
// that bypasses the save path in html-block.ts (a copy, a raw text edit). The
// save path captures on its own. Imported lazily so puppeteer stays out of
// this module's graph.
function htmlSourceSaved(row: Pick<ColumnRow, "id" | "type" | "created_by">): void {
  if (row.type !== "html") return;
  void import("./screenshot").then((m) => m.triggerHtmlBlockCapture(row.id, row.created_by));
}

// The size cap for HTML sources, applied by every write that can change a
// block's `text` without knowing its type. Only a source over the cap costs a
// lookup.
async function assertTextFits(column_id: number, text: string | undefined): Promise<void> {
  if (text === undefined || !htmlSourceTooLarge(text)) return;
  const [row] = await db
    .select({ type: column.type })
    .from(column)
    .where(eq(column.id, column_id))
    .limit(1);
  if (row?.type === "html") throw new HtmlBlockTooLargeError();
}

// Add a channel as a column inside another channel (Are.na-style). The column
// carries no content of its own — it links to `linked_channel_id`. Auth (owning
// the host, the linked channel being public) is enforced by the action.
export async function addChannelColumn(input: {
  created_by: string;
  channel_id: number;
  linked_channel_id: number;
}): Promise<Column> {
  const row = await insertColumn({
    type: "channel",
    channel_id: input.channel_id,
    linked_channel_id: input.linked_channel_id,
    created_by: input.created_by,
  });
  return toColumn(row);
}

export async function updateColumnTitle(column_id: number, title: string): Promise<void> {
  await db.update(column).set({ title }).where(eq(column.id, column_id));
}

export async function updateColumnDescription(
  column_id: number,
  description: string,
): Promise<void> {
  await db.update(column).set({ description }).where(eq(column.id, column_id));
}

export async function updateColumnTags(column_id: number, tags: string[]): Promise<void> {
  await db.update(column).set({ tags }).where(eq(column.id, column_id));
}

// Move a block to another channel. The block keeps its id, created_at, title,
// description, tags, and content — and, for a url block, the screenshot cached
// against its URL. Returns the updated row, or null when the block no longer
// exists. Authorization (owning both channels) is enforced by the caller.
//
// Its manual position doesn't come with it: a key only orders a block against
// the other blocks of one channel, and carried across it would drop the block
// at an arbitrary point in the destination. It arrives at the head instead,
// like anything else newly added there.
export async function moveColumn(column_id: number, channel_id: number): Promise<Column | null> {
  const [from] = await db
    .select({ channel_id: column.channel_id })
    .from(column)
    .where(eq(column.id, column_id))
    .limit(1);
  const [row] = await db
    .update(column)
    .set({ channel_id, position: await headPosition(channel_id) })
    .where(eq(column.id, column_id))
    .returning();
  if (!row) return null;
  // A canvas in the old channel loses the block's element; the new one lists it
  // as unplaced. A canvas position doesn't travel, for the same reason the
  // manual position doesn't.
  if (from && from.channel_id !== row.channel_id) {
    publishRealtime({ type: "block.removed", channelId: from.channel_id, columnId: row.id });
    publishRealtime({ type: "block.added", channelId: row.channel_id, columnId: row.id });
  }
  return toColumn(row);
}

// Duplicate a block into another channel, leaving the source untouched. The new
// row copies every content field but gets a new channel/creator and its own
// `image` (the action passes a fresh media reference for media blocks, so the
// copy and the original don't share a media row — deleting one mustn't dangle
// the other). Authorization is enforced by the action.
export async function copyColumn(input: {
  source: Column;
  channel_id: number;
  created_by: string;
  // Media URL for the copy: a fresh media reference for media blocks, the
  // source's external URL for url/external-image blocks, or null.
  image: string | null;
}): Promise<Column> {
  const { source } = input;
  // A viewer-side read leaves an html block's source out (see ColumnRender), so
  // the copy takes it from the row rather than trusting `source.text`.
  const text = source.type === "html" ? await columnText(source.id) : source.text;
  const row = await insertColumn({
    type: source.type,
    title: source.title,
    description: source.description,
    url: source.url,
    text,
    image: input.image,
    linked_channel_id: source.linked_channel_id,
    tags: source.tags,
    channel_id: input.channel_id,
    created_by: input.created_by,
  });
  htmlSourceSaved(row);
  return toColumn(row);
}

async function columnText(column_id: number): Promise<string | null> {
  const [row] = await db
    .select({ text: column.text })
    .from(column)
    .where(eq(column.id, column_id))
    .limit(1);
  return row?.text ?? null;
}

// Copy a block into another channel, minting the copy its own media reference
// when the source holds one, so deleting either column later can't dangle the
// other's image. A url block, or an image hosted somewhere else, keeps the
// source URL — nothing here owns those bytes to re-mint.
//
// The copy's media takes the *target* channel's privacy, which is the point of
// re-minting rather than reusing the URL: a copy into a private channel must
// not keep pointing at public media.
//
// Authorization belongs to the caller — read the source, contribute to the
// target (which is also where the block quota is charged, a copy being a new
// block). Shared by the web app's copyColumnAction and the API's copyBlock so
// the media rule has one home.
export async function copyColumnInto(input: {
  source: Column;
  channel_id: number;
  created_by: string;
  targetPrivate: boolean;
}): Promise<Column> {
  let image = input.source.image ?? null;
  const mediaId = image ? mediaIdFromUrl(image) : null;
  if (mediaId) {
    const media = await getMedia(mediaId);
    if (media) {
      image = await createMedia(
        media.sha256,
        input.created_by,
        input.targetPrivate ? "private" : "public",
      );
    }
  }
  return copyColumn({
    source: input.source,
    channel_id: input.channel_id,
    created_by: input.created_by,
    image,
  });
}

// Set title and/or description in one update — used to pre-fill a URL block
// from its page metadata after capture.
export async function updateColumnMeta(
  column_id: number,
  fields: { title?: string; description?: string },
): Promise<void> {
  await db.update(column).set(fields).where(eq(column.id, column_id));
}

// Partial update of a block's editable fields (title/description/text/url/image),
// returning the updated row. Used by the REST API and MCP block-edit handlers,
// which pick the allowed fields per block type before calling this. Callers must
// authorize ownership first.
export async function updateColumn(
  column_id: number,
  fields: Partial<Pick<Column, "title" | "description" | "text" | "url" | "image">>,
): Promise<Column> {
  await assertTextFits(column_id, fields.text);
  const [row] = await db.update(column).set(fields).where(eq(column.id, column_id)).returning();
  if (!row) {
    throw new Error("Block not found.");
  }
  return toColumn(row);
}

export async function deleteColumn(column_id: number): Promise<void> {
  const [row] = await db.delete(column).where(eq(column.id, column_id)).returning({
    type: column.type,
    image: column.image,
    url: column.url,
    channel_id: column.channel_id,
  });
  if (!row) return;
  publishRealtime({ type: "block.removed", channelId: row.channel_id, columnId: column_id });
  // Drop the deleted block's media reference (no-op for external image URLs);
  // the blob is GC'd if this was its last reference.
  if (row.image) {
    await deleteMediaByUrl(row.image);
  }
  // A URL block's screenshot lives in the shared per-URL `screenshot` cache,
  // not on the column. When the last column linking this URL (across all users)
  // is gone, GC the cached screenshot and its blob too.
  if (row.type === "url" && row.url) {
    await deleteScreenshotIfUnreferenced(row.url);
  }
  // An html block's picture belongs to that block alone.
  if (row.type === "html") {
    await deleteScreenshotRow(htmlPreviewKey(column_id));
  }
  // Same story for a tweet block's shared snapshot + self-hosted media.
  if (row.type === "tweet" && row.url) {
    const id = tweetIdFromUrl(row.url);
    if (id) await deleteTweetIfUnreferenced(id, row.url);
  }
}

// Drop the cached screenshot for `url` (and GC its blob) once no column
// anywhere still references that URL. No-op while any column still links it.
// ponytail: a column re-added between the count check and the delete would lose
// its cached screenshot (a re-capture, not a crash); acceptable for a GC path.
export async function deleteScreenshotIfUnreferenced(url: string): Promise<void> {
  const [stillReferenced] = await db
    .select({ id: column.id })
    .from(column)
    .where(eq(column.url, url))
    .limit(1);
  if (stillReferenced) return;
  await deleteScreenshotRow(url);
}

async function deleteScreenshotRow(key: string): Promise<void> {
  const [dropped] = await db
    .delete(screenshot)
    .where(eq(screenshot.url, key))
    .returning({ image_url: screenshot.image_url });
  if (dropped?.image_url) {
    await deleteMediaByUrl(dropped.image_url);
  }
}

// How many blocks a channel holds. With a `query` it counts what that query
// would return instead (its search and type filter; paging and sort don't
// change a count), which is what the board's controls report as a result count.
export async function getChannelColumnCount(
  channel_id: number,
  query: ColumnQuery = {},
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(column)
    .where(and(...columnFilters(channel_id, query)));
  return row?.count ?? 0;
}

// Block counts for many channels in a single grouped query instead of one
// count(*) per channel. Returns a map keyed by channel id; a channel with no
// blocks is absent (callers default to 0). Backs the profile grid.
export async function getChannelColumnCounts(channelIds: number[]): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  if (channelIds.length === 0) return counts;
  const rows = await db
    .select({ channel_id: column.channel_id, count: sql<number>`count(*)::int` })
    .from(column)
    .where(inArray(column.channel_id, channelIds))
    .groupBy(column.channel_id);
  for (const r of rows) counts.set(r.channel_id, r.count);
  return counts;
}

// Save a text block's markdown, returning the updated block so the caller gets
// the freshly rendered `html` back with it (the grid card shows that, not the
// source). Null when the block no longer exists.
export async function updateColumnText(column_id: number, text: string): Promise<Column | null> {
  await assertTextFits(column_id, text);
  const [row] = await db.update(column).set({ text }).where(eq(column.id, column_id)).returning();
  if (row) htmlSourceSaved(row);
  return row ? toColumn(row) : null;
}
