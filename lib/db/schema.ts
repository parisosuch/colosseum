// Drizzle schema — the single migration surface for every table, including the
// Better Auth ones (user/session/account/verification). Auth runs in-process
// and owns the `user` table here, so owner / creator / user columns carry real
// foreign keys with the same cascade behavior the old auth.users FKs had.
//
// The auth tables use uuid ids (Better Auth is configured with
// `generateId: "uuid"` in lib/auth.ts) so the pre-existing uuid user columns
// keep their type. Their property names are camelCase because the Better Auth
// Drizzle adapter looks fields up by its own field names.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// ---------------------------------------------------------------------------
// Better Auth tables
// ---------------------------------------------------------------------------

export const user = pgTable("user", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  // Instance admin (the self-hoster). The first account to sign up is promoted
  // automatically in lib/auth.ts; admins moderate content and set limits.
  is_admin: boolean("is_admin").notNull().default(false),
  // A banned user is treated as signed out by getSessionUser.
  banned: boolean("banned").notNull().default(false),
  // Per-user overrides for the global limits in app_settings. null = fall back
  // to the global default; a set value (0 = none, N = cap) wins over it.
  invite_limit: integer("invite_limit"),
  column_limit: integer("column_limit"),
});

// Outbound-email configuration, stored alongside the other runtime settings so
// an admin can point the instance at Resend or an SMTP server without a
// rebuild. `provider = null` (or missing config) logs mail to the console.
// Secrets (resend_api_key, smtp_pass) live here; the admin API redacts them
// before they reach the browser (see lib/colosseum/admin.ts).
export type EmailSettings = {
  provider: "resend" | "smtp" | null;
  from: string;
  resend_api_key: string;
  smtp_host: string;
  smtp_port: number | null;
  smtp_user: string;
  smtp_pass: string;
};

// Instance-wide settings the admin edits at runtime (env vars would need a
// rebuild). A single row, pinned to id = 1 by a check constraint. Every limit
// uses the same convention: null = unlimited, 0 = none, N = cap.
export const appSettings = pgTable(
  "app_settings",
  {
    id: integer("id").primaryKey().default(1),
    max_invites_per_user: integer("max_invites_per_user"),
    max_columns_per_user: integer("max_columns_per_user"),
    email: jsonb("email").$type<EmailSettings>(),
    updated_at: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check("app_settings_singleton", sql`${t.id} = 1`)],
);

export const session = pgTable("session", {
  id: uuid("id").primaryKey().defaultRandom(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: uuid("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = pgTable("account", {
  id: uuid("id").primaryKey().defaultRandom(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: uuid("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: uuid("id").primaryKey().defaultRandom(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// ---------------------------------------------------------------------------
// App tables
// ---------------------------------------------------------------------------

// Per-type email toggles. In-app notifications are always recorded; each flag
// only gates whether that notification type is also emailed. Keys mirror the
// notification `type` enum; every type defaults on.
export type EmailNotificationPrefs = {
  comment: boolean;
  mention: boolean;
  connect: boolean;
  member: boolean;
};

export const DEFAULT_EMAIL_NOTIFICATION_PREFS: EmailNotificationPrefs = {
  comment: true,
  mention: true,
  connect: true,
  member: true,
};

// Everything that can hold a handle and own channels: a person (`kind = "user"`,
// backed by a Better Auth `user` row) or a group. `/{handle}` is a single route
// segment, so users and groups have to draw from one pool of handles — and only
// one table can enforce that, since cross-table uniqueness is not a constraint
// Postgres can express. That is why the handle lives here rather than beside the
// per-person settings in user_profile.
//
// `user_id` is set exactly when `kind = 'user'` (the check below), and cascades
// from `user`, which preserves the behaviour the old channel.owner_id FK had:
// delete a person, their owner row goes, and their channels go with it. A group
// has no such link, so its channels outlive whoever created it.
//
// Not named `account` — Better Auth already owns a table by that name above.
export const owner = pgTable(
  "owner",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind", { enum: ["user", "group"] }).notNull(),
    handle: text("handle").notNull().unique(),
    avatar_url: text("avatar_url"),
    about: text("about"),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    user_id: uuid("user_id").references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [
    // One owner row per person. Groups all carry a null user_id, and Postgres
    // treats nulls as distinct in a unique index, so this constrains only users.
    unique().on(t.user_id),
    check("owner_user_id_iff_user_kind", sql`(${t.kind} = 'user') = (${t.user_id} is not null)`),
    // Explore feed orders new members by join time (filtered to kind = 'user').
    index("owner_created_at_idx").on(t.created_at),
    // Profile search, and the comment @-mention autocomplete behind it. Both
    // run ILIKE '%term%' over handle/about, which a btree can't serve because
    // of the leading wildcard, so each searched column needs a trigram GIN
    // (pg_trgm) the same way channel and column search do. Groups become
    // searchable and mentionable by sitting in this table.
    index("owner_handle_trgm_idx").using("gin", sql`${t.handle} gin_trgm_ops`),
    index("owner_about_trgm_idx").using("gin", sql`${t.about} gin_trgm_ops`),
  ],
);

// The group half of `owner`: a handle several people share and collect into.
// Keyed by the owner row rather than carrying an id of its own, so
// `group_member.group_id` compares directly against `channel.owned_by` with no
// table in between, and deleting the owner takes the group with it.
export const group = pgTable("group", {
  owner_id: uuid("owner_id")
    .primaryKey()
    .references(() => owner.id, { onDelete: "cascade" }),
  // Display name. The handle lives on `owner` with everyone else's.
  name: text("name").notNull(),
  // Who made it, kept for provenance only — they hold no standing privilege,
  // and the group outlives their account (hence set null rather than cascade).
  created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// What a member may do with the group's channels:
//   owner  — everything an admin may, plus deleting the group and handing the
//            owner role to someone else. Exactly one per group.
//   admin  — manage the group's channels (settings, delete) and its roster.
//   member — contribute blocks to the group's channels, and read the private
//            ones (which is what replaces a per-channel roster for them).
export const GROUP_ROLES = ["owner", "admin", "member"] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

export const groupMember = pgTable(
  "group_member",
  {
    group_id: uuid("group_id")
      .notNull()
      .references(() => group.owner_id, { onDelete: "cascade" }),
    user_id: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role", { enum: GROUP_ROLES }).notNull(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.group_id, t.user_id] }),
    // The enum on the column above is TypeScript's alone. This role decides who
    // may delete a channel, so the database gets to refuse a bad one too.
    check("group_member_role_valid", sql`${t.role} in ('owner', 'admin', 'member')`),
    // At most one owner per group, enforced where it can't be raced. The "at
    // least one" half can't be an index — removing the last owner is a delete,
    // and no constraint fires on the rows that stay — so lib/colosseum/group.ts
    // guards that end.
    uniqueIndex("group_one_owner_idx")
      .on(t.group_id)
      .where(sql`${t.role} = 'owner'`),
    // Resolving which groups a viewer acts for, on every authorized read.
    index("group_member_user_id_idx").on(t.user_id),
  ],
);

// Per-person settings that have nothing to do with owning channels. The handle,
// avatar and bio moved to `owner`; what is left is the notification preferences,
// which belong to a human being and never to a group.
export const userProfile = pgTable("user_profile", {
  user_id: uuid("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  email_notifications: jsonb("email_notifications")
    .$type<EmailNotificationPrefs>()
    .notNull()
    .default(DEFAULT_EMAIL_NOTIFICATION_PREFS),
});

export const channel = pgTable(
  "channel",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    title: text("title").notNull(),
    description: text("description"),
    // Access mode: `public` (all read, owner writes), `open` (all read, anyone
    // writes), `private` (owner + channel_member rows read and write).
    access: text("access", { enum: ["public", "open", "private"] })
      .notNull()
      .default("public"),
    // The owner row (a person or a group), not a user id. Renamed from
    // `owner_id` when owners stopped being people: the old name held a value
    // that compared equal to a session's user id, and keeping it would have let
    // every one of those comparisons go on type-checking while quietly meaning
    // something else.
    owned_by: uuid("owned_by")
      .notNull()
      .references(() => owner.id, { onDelete: "cascade" }),
    updated_at: timestamp("updated_at", { withTimezone: true }),
    tags: text("tags").array().notNull().default([]),
  },
  (t) => [
    // Explore feed orders newly created channels by time.
    index("channel_created_at_idx").on(t.created_at),
    // getOwnerChannels / getOwnerPublicChannels filtering on the owner.
    index("channel_owned_by_idx").on(t.owned_by),
    // Channel search. It ORs `tags @> ARRAY[...]` with ILIKE '%term%' across
    // title/description, so every OR branch needs an index or the planner
    // seq-scans the whole thing: a GIN for tag containment plus trigram GINs
    // (pg_trgm) for the substring matches.
    index("channel_tags_gin_idx").using("gin", t.tags),
    index("channel_title_trgm_idx").using("gin", sql`${t.title} gin_trgm_ops`),
    index("channel_description_trgm_idx").using("gin", sql`${t.description} gin_trgm_ops`),
  ],
);

// Members of a `private` channel: everyone here (plus the owner, who is an
// implicit member and never stored) may read and add to the channel. Meaningless
// for public/open channels. Both FKs cascade, so a row vanishes with its channel
// or its user.
export const channelMember = pgTable(
  "channel_member",
  {
    channel_id: bigint("channel_id", { mode: "number" })
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    user_id: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.channel_id, t.user_id] })],
);

// Postgres bytea as a Uint8Array. Drizzle's pg-core has no built-in for it.
const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

// A channel's canvas: the merged Yjs document (Y.encodeStateAsUpdate), written
// by the realtime server (lib/realtime/) a second or so after edits settle. One
// row per channel that has ever had a canvas; a channel without one opens to an
// empty canvas. The doc refers to blocks by column id and never copies their
// content, so it cascades with the channel but not with any block — the server
// prunes elements for blocks that are gone.
export const channelCanvas = pgTable("channel_canvas", {
  channel_id: bigint("channel_id", { mode: "number" })
    .primaryKey()
    .references(() => channel.id, { onDelete: "cascade" }),
  doc: bytea("doc").notNull(),
  // Whether the saved doc holds any element, written with every save. The
  // channel page reads it to decide whether a non-editor gets the canvas
  // button, without loading the doc. An emptied canvas keeps its row (and its
  // Yjs delete set, so a stale offline client can't bring elements back) and
  // has this false.
  has_elements: boolean("has_elements").notNull().default(false),
  updated_at: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// Version history for a channel's canvas: full Yjs docs, written by the
// realtime server (lib/realtime/canvas-history.ts) when an editing session goes
// quiet and right before a restore, plus named restore points a channel
// manager saves. `editors` holds who edited since the channel's previous
// version, which is how a manager finds who wiped the canvas. It has no FK, so
// a deleted user's id stays and simply stops resolving to a handle. Automatic
// versions thin out over time (lib/realtime/canvas-retention.ts); named ones
// never expire.
export const channelCanvasVersion = pgTable(
  "channel_canvas_version",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    channel_id: bigint("channel_id", { mode: "number" })
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    doc: bytea("doc").notNull(),
    // Set for a named restore point, null for an automatic version.
    name: text("name"),
    // Who saved a named restore point; null for automatic versions.
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    editors: uuid("editors").array().notNull(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("channel_canvas_version_channel_id_idx").on(t.channel_id, t.id)],
);

// "column" is a reserved SQL keyword; Drizzle quotes the table name for us.
export const column = pgTable(
  "column",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    type: text("type", {
      enum: [
        "url",
        "text",
        "image",
        "channel",
        "pdf",
        "video",
        "tweet",
        "youtube",
        "youtube_channel",
        "spotify",
        "github",
        "instagram",
        // Markup, CSS and JS in `text`, served sandboxed by /api/html/<id>.
        "html",
      ],
    }).notNull(),
    title: text("title"),
    description: text("description"),
    url: text("url"),
    text: text("text"),
    image: text("image"),
    created_by: uuid("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    channel_id: bigint("channel_id", { mode: "number" })
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    // Set only for `channel` columns: the channel this column links to. Cascades,
    // so the column disappears if the linked channel is deleted.
    linked_channel_id: bigint("linked_channel_id", { mode: "number" }).references(
      () => channel.id,
      {
        onDelete: "cascade",
      },
    ),
    tags: text("tags").array().notNull().default([]),
    // Where the block sits in a hand-arranged channel: a fractional index (see
    // lib/fractional-index.ts), compared as plain text. Only the "manual" sort
    // reads it; the time and title sorts ignore it entirely.
    //
    // Nullable, and every read orders it `nulls last`, which is what lets the
    // column be added to a live table without a rewrite and without inventing
    // an order for the rows that predate it. The backfill in scripts/data/
    // fills a deployment's existing rows, every insert assigns one, and a
    // reorder fills in whatever channel it touches — so a null means "nobody
    // has arranged this channel yet", never a broken row.
    position: text("position"),
  },
  (t) => [
    // Explore feed orders newly added blocks by time.
    index("column_created_at_idx").on(t.created_at),
    // The manual sort's `position asc nulls last`, and the head/neighbour
    // lookups a reorder does inside one channel. Ascending btrees are nulls-last
    // by default in Postgres, so this index serves that ordering as written.
    index("column_channel_id_position_idx").on(t.channel_id, t.position),
    // getChannelColumns / getChannelColumnCount filtering and sorting on channel_id, created_at.
    index("column_channel_id_created_at_idx").on(t.channel_id, t.created_at.desc()),
    // The channel board's title_az / title_za sorts, and the block quota's
    // count of a user's blocks — all three otherwise scan the whole table.
    // Both title orderings are `nulls last` (untitled blocks sort to the end
    // either way), and a btree only serves an ordering it was built with: the
    // ascending index cannot answer `desc nulls last`, so the sorts need one
    // index each.
    index("column_channel_id_title_idx").on(t.channel_id, t.title),
    index("column_channel_id_title_desc_idx").on(t.channel_id, t.title.desc()),
    index("column_created_by_idx").on(t.created_by),
    // Screenshot GC checks whether any column still references a url (exact
    // match — this btree stays for equality lookups; the trigram index below is
    // only for ILIKE search).
    index("column_url_idx").on(t.url),
    // Cascade delete + withLinkedChannels look up columns by linked channel.
    index("column_linked_channel_id_idx").on(t.linked_channel_id),
    // Block search. Same shape as channel search: `tags @> ARRAY[...]` ORed with
    // ILIKE '%term%' across title/description/text/url. A tag GIN plus a trigram
    // GIN (pg_trgm) per searched column so no OR branch forces a seq scan.
    index("column_tags_gin_idx").using("gin", t.tags),
    index("column_title_trgm_idx").using("gin", sql`${t.title} gin_trgm_ops`),
    index("column_description_trgm_idx").using("gin", sql`${t.description} gin_trgm_ops`),
    index("column_text_trgm_idx").using("gin", sql`${t.text} gin_trgm_ops`),
    index("column_url_trgm_idx").using("gin", sql`${t.url} gin_trgm_ops`),
  ],
);

// A block a user saved to look at later. Private to that user: nothing reads
// another user's rows. Both sides cascade, so deleting the user or the block
// removes the save. Reads still check the block's channel at query time, since
// a save outlives the access it was made under (a channel going private, a
// member being removed) and nothing deletes it when that changes.
export const savedBlock = pgTable(
  "saved_block",
  {
    user_id: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    column_id: bigint("column_id", { mode: "number" })
      .notNull()
      .references(() => column.id, { onDelete: "cascade" }),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One save per user per block, which is what makes saving idempotent.
    primaryKey({ columns: [t.user_id, t.column_id] }),
    // The Saved page: one user's saves, newest first.
    index("saved_block_user_id_created_at_idx").on(t.user_id, t.created_at.desc()),
    // The column cascade looks saves up by block.
    index("saved_block_column_id_idx").on(t.column_id),
  ],
);

// The Tailwind CSS compiled from an HTML block's source, inlined when
// /api/html/<id> serves it (lib/colosseum/html-tailwind.ts). A side table
// rather than a column on `column`, so board and search reads that select
// whole column rows never carry it. `source_hash` is what the row was built
// from; when it no longer matches the block's source, serving rebuilds it.
// `css` is null when the source uses no Tailwind or the compile failed, and
// `error` holds the failure.
export const htmlBlockCss = pgTable("html_block_css", {
  column_id: bigint("column_id", { mode: "number" })
    .primaryKey()
    .references(() => column.id, { onDelete: "cascade" }),
  source_hash: text("source_hash").notNull(),
  css: text("css"),
  error: text("error"),
  compiled_at: timestamp("compiled_at", { withTimezone: true }).notNull().defaultNow(),
});

// A comment thread pinned to a channel's canvas. It sits on an element of the
// canvas doc (`element_id`, plus an offset from the element's x/y) or on a bare
// point in world space. When its element is deleted, the realtime server writes
// the element's last world position into `x`/`y`, moves `element_id` to
// `last_element_id` and nulls it, so the thread stays where it was as a free
// pin. If an element with that id comes back (an undo, a restore), the server
// pins the thread to it again with its old offset. `x`/`y` are only
// authoritative while `element_id` is null; for a pinned thread they're the
// position last seen. The thread's comments are `comment` rows with `thread_id`
// set.
export const canvasThread = pgTable(
  "canvas_thread",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    channel_id: bigint("channel_id", { mode: "number" })
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    // Yjs element id (a key of the doc's `elements` map). Null for a free pin.
    element_id: text("element_id"),
    // The element a free pin was on before that element was deleted. Null for a
    // thread started on a bare point, and for a pinned one.
    last_element_id: text("last_element_id"),
    offset_x: real("offset_x"),
    offset_y: real("offset_y"),
    x: doublePrecision("x").notNull(),
    y: doublePrecision("y").notNull(),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // The comments panel lists a channel's threads; the realtime server loads the
  // anchored ones when a canvas opens.
  (t) => [index("canvas_thread_channel_id_created_at_idx").on(t.channel_id, t.created_at)],
);

// Comments on a block ("column") or in a canvas thread. Exactly one of
// `column_id` and `thread_id` is set. Anyone who can read the channel can post;
// the author or the channel's managers can delete. Cascades on every FK so a
// comment vanishes with its block, its thread or its author.
export const comment = pgTable(
  "comment",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    column_id: bigint("column_id", { mode: "number" }).references(() => column.id, {
      onDelete: "cascade",
    }),
    thread_id: bigint("thread_id", { mode: "number" }).references(() => canvasThread.id, {
      onDelete: "cascade",
    }),
    author_id: uuid("author_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
  },
  (t) => [
    // A block's comments are fetched by column_id, oldest first, and a canvas
    // thread's by thread_id the same way.
    index("comment_column_id_created_at_idx").on(t.column_id, t.created_at),
    index("comment_thread_id_created_at_idx").on(t.thread_id, t.created_at),
    check("comment_one_parent", sql`(${t.column_id} is not null) <> (${t.thread_id} is not null)`),
  ],
);

// In-app notifications: someone (actor) did something to the recipient's
// content. `type` says what; `channel_id`/`column_id`/`comment_id` locate the
// subject (all cascade, so a notification vanishes with what it points at).
// `read_at` null = unread. Actor cascades too, so removing a user clears the
// notifications they caused.
export const notification = pgTable(
  "notification",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    recipient_id: uuid("recipient_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    actor_id: uuid("actor_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    type: text("type", { enum: ["comment", "mention", "connect", "member"] }).notNull(),
    // What the notification is about: a channel (or a block within one), or a
    // group. Exactly one is set — see the check below. For `connect` the channel
    // is the *host* — the one the recipient's channel was added to — which is
    // where the link should land.
    channel_id: bigint("channel_id", { mode: "number" }).references(() => channel.id, {
      onDelete: "cascade",
    }),
    // Set instead of `channel_id` when someone is added to a group. A group's
    // owner row is its id, so this points there and cascades with it.
    group_id: uuid("group_id").references(() => owner.id, { onDelete: "cascade" }),
    // Set for comment/mention on a block (the block) and for `connect` (the
    // channel column created inside the host, whose linked_channel_id names the
    // subject). Null for comment/mention in a canvas thread, whose thread is
    // reached through `comment_id`.
    column_id: bigint("column_id", { mode: "number" }).references(() => column.id, {
      onDelete: "cascade",
    }),
    // Set for comment/mention: the comment that triggered it, so the row and its
    // email can quote the body. Null on rows created before this column existed.
    // Deleting the comment nulls it rather than cascading: the notification is
    // history and stays in the feed and the unread count with its quote dropped,
    // and — because `email_sent_at` below is the only quiet-period anchor —
    // cascading would let delete-and-repost email the recipient without bound.
    comment_id: bigint("comment_id", { mode: "number" }).references(() => comment.id, {
      onDelete: "set null",
    }),
    // Set for comment/mention in a canvas thread, which is where the link
    // lands. Unlike `comment_id` it survives the comment's deletion; it
    // cascades with the thread, like `column_id` does with a block.
    thread_id: bigint("thread_id", { mode: "number" }).references(() => canvasThread.id, {
      onDelete: "cascade",
    }),
    // When this notification was emailed, or null if it never was (toggle off,
    // or suppressed as part of a burst). Read back to decide whether a later
    // notification about the same subject is still inside the quiet period, so
    // sustained activity can't suppress every email after the first.
    email_sent_at: timestamp("email_sent_at", { withTimezone: true }),
    read_at: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    // The bell feed and unread count both scan one recipient's rows, newest first.
    index("notification_recipient_id_created_at_idx").on(t.recipient_id, t.created_at.desc()),
    // Deleting a canvas thread cascades here; without it each delete scans the
    // table.
    index("notification_thread_id_idx").on(t.thread_id),
    // A notification points at exactly one subject; the render path picks its
    // message and its link off whichever one is set.
    check(
      "notification_one_subject",
      sql`(${t.channel_id} is not null) <> (${t.group_id} is not null)`,
    ),
  ],
);

export const screenshot = pgTable("screenshot", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  url: text("url").notNull().unique(),
  image_url: text("image_url"),
  title: text("title"),
  captured_at: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  description: text("description"),
});

// Deletion-resilient snapshot of an embedded tweet, keyed by its snowflake id
// and shared across every `tweet` column that links it (like `screenshot` is
// shared per URL). Captured once when a tweet block is first added, then served
// from here forever — we never re-fetch, so a later deletion on X can't
// overwrite the copy. `data` is the react-tweet `Tweet` object with its media
// URLs already rewritten to self-hosted `/api/media/<id>` blobs; `media_urls`
// lists those references so they can be GC'd when the last block is removed.
export const tweet = pgTable("tweet", {
  id: text("id").primaryKey(),
  data: jsonb("data").notNull(),
  media_urls: text("media_urls").array().notNull().default([]),
  captured_at: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
});

// Content-addressed file metadata. The bytes live in the pluggable object
// store keyed <sha[0:2]>/<sha> (local disk or S3; see lib/colosseum/blob.ts);
// identical uploads share one row and one object.
export const blobs = pgTable("blobs", {
  sha256: text("sha256").primaryKey(),
  mime: text("mime").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  // Set once ensureThumbnail has stored the `.thumb` rendition, so the serving
  // route can skip a storage probe it already knows the answer to. Only ever
  // false→true, and false is always safe: it costs the probe, which is what
  // every request paid before this existed. Never default it to true — a blob
  // predating the thumbnail work has no rendition to find.
  has_thumbnail: boolean("has_thumbnail").notNull().default(false),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  created_by: uuid("created_by")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

// One reference to a blob. Visibility lives here, never on the blob:
// content-addressing dedupes identical bytes into one blob, so the same bytes
// can back a public and a private image at once. URLs carry media.id — no
// endpoint serves bytes by hash. Deleting a blobs row is FK-restricted while
// any media row still references it (the reference count).
export const media = pgTable("media", {
  id: uuid("id").primaryKey().defaultRandom(),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  owner_id: uuid("owner_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  blob_sha256: text("blob_sha256")
    .notNull()
    .references(() => blobs.sha256),
  visibility: text("visibility", { enum: ["public", "private"] }).notNull(),
});

export const apiToken = pgTable("api_token", {
  id: uuid("id").primaryKey().defaultRandom(),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  user_id: uuid("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  name: text("name"),
  token_prefix: text("token_prefix").notNull(),
  token_hash: text("token_hash").notNull().unique(),
  last_used_at: timestamp("last_used_at", { withTimezone: true }),
});

// "Anyone with the link" access to a private channel, or to one block in it.
// The URL carries a random token; only its sha256 is stored, so the link can be
// shown once at creation and never read back out of the database. A channel
// can hold any number of links, each revoked on its own. `block_id` set means
// the link opens that block alone. `expires_at` null means it never expires.
export const shareLink = pgTable(
  "share_link",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    channel_id: bigint("channel_id", { mode: "number" })
      .notNull()
      .references(() => channel.id, { onDelete: "cascade" }),
    block_id: bigint("block_id", { mode: "number" }).references(() => column.id, {
      onDelete: "cascade",
    }),
    token_hash: text("token_hash").notNull().unique(),
    label: text("label"),
    created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
    expires_at: timestamp("expires_at", { withTimezone: true }),
    revoked_at: timestamp("revoked_at", { withTimezone: true }),
  },
  // block_id is indexed for the cascade: every block delete looks here.
  (t) => [
    index("share_link_channel_id_idx").on(t.channel_id),
    index("share_link_block_id_idx").on(t.block_id),
  ],
);

export const inviteCode = pgTable("invite_code", {
  code: text("code").primaryKey(),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  created_by: uuid("created_by").references(() => user.id, { onDelete: "set null" }),
  max_uses: integer("max_uses").notNull().default(1),
  uses: integer("uses").notNull().default(0),
  note: text("note"),
});

export const inviteRedemption = pgTable(
  "invite_redemption",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    code: text("code")
      .notNull()
      .references(() => inviteCode.code, { onDelete: "cascade" }),
    user_id: uuid("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    redeemed_at: timestamp("redeemed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.user_id)],
);

// The ledger for one-shot data migrations (`scripts/data/`), the same idea as
// drizzle's `__drizzle_migrations` but for data rather than schema. A row means
// that migration has fully converged and will never be run again; a migration
// that fails, or that reports it still has work left, leaves no row and is
// retried on the next boot. See lib/colosseum/data-migration.ts.
export const dataMigration = pgTable("data_migration", {
  // The migration's filename stem, e.g. "0001-sync-blobs-to-object-store".
  id: text("id").primaryKey(),
  applied_at: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
});
