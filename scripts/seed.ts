// Deterministic dev + test fixtures. Run it directly to populate a local DB:
//   bun --conditions=react-server scripts/seed.ts   (or: make seed)
// and import { seed, USERS, ... } from it to set up the test suite.
//
// It is idempotent: every run first removes the rows it owns (by the fixed
// seed user ids and invite codes) and re-inserts them, so re-running — or
// chaining after `make db-reset` — always lands on the same known state.

import { inArray } from "drizzle-orm";

import { auth } from "@/lib/auth";
import { htmlPreviewKey } from "@/lib/block-preview";
import { db } from "@/lib/db";
import {
  account,
  appSettings,
  channel,
  channelMember,
  column,
  comment,
  group,
  groupMember,
  inviteCode,
  inviteRedemption,
  owner,
  screenshot,
  user,
  userProfile,
} from "@/lib/db/schema";

// `id` is the Better Auth user id; `ownerId` is the `owner` row the user's
// channels hang off. Two distinct ids for the same person, deterministic so a
// re-seed reuses them and tests can assert on either without a lookup.
type SeedUser = {
  id: string;
  ownerId: string;
  name: string;
  email: string;
  handle: string;
  about: string;
};

export const USERS: Record<"alice" | "bob", SeedUser> = {
  alice: {
    id: "10000000-0000-4000-8000-000000000001",
    ownerId: "30000000-0000-4000-8000-000000000001",
    name: "Alice Seed",
    email: "alice@example.test",
    handle: "alice",
    about: "Collector of nice things.",
  },
  bob: {
    id: "10000000-0000-4000-8000-000000000002",
    ownerId: "30000000-0000-4000-8000-000000000002",
    name: "Bob Seed",
    email: "bob@example.test",
    handle: "bob",
    about: "Takes photos.",
  },
};

// A group fixture: alice owns it, bob is a plain member, and carol-the-outsider
// is nobody. Deterministic ids so tests can name it without a lookup, in a 5000…
// range clear of the user (1000…/2000…) and owner (3000…/4000…) ids.
export const GROUPS = {
  studio: {
    id: "50000000-0000-4000-8000-000000000001",
    handle: "studio",
    name: "Studio",
  },
};

// Handles the group tests create and delete themselves. Listed here so the seed
// can clear them too: a group's owner row hangs off no user, so the cascade that
// removes the fixture people never reaches one, and a test that failed before
// its cleanup would otherwise fail every later run on the taken handle.
export const SCRATCH_GROUP_HANDLES = ["kiln-test", "kiln-doomed"];

// Channels the studio group owns, one of each visibility, so tests can check
// that a member reads the private one and an outsider does not.
export const GROUP_CHANNELS = {
  studioPublic: { title: "Studio Shelf", tags: ["studio"] },
  studioPrivate: { title: "Studio Backroom", tags: [] as string[] },
};

export const CHANNELS = {
  aliceDesign: { title: "Design Inspiration", tags: ["design", "ui"] },
  alicePrivate: { title: "Private Notes", tags: [] as string[] },
  // Open (collaborative): anyone signed in may add blocks.
  aliceOpen: { title: "Open Collab", tags: ["open"] },
  bobPhoto: { title: "Photography", tags: ["photo"] },
  // Private group owned by bob; alice is an invited member (see channelMember
  // insert below), so she can read + contribute but strangers cannot.
  bobGroup: { title: "Bob Group", tags: [] as string[] },
  // HTML blocks to try the sandbox and editor against.
  aliceHtml: { title: "HTML Sketches", tags: ["html"] },
};

// Sources for the seeded HTML blocks: a Tailwind card, a block that runs a
// script inside the sandbox, and one in Alice's private channel so its signed
// URL gets exercised. Titles come from each document's <title>.
const HTML_SOURCES = {
  tailwindCard: `<!doctype html>
<title>Tailwind card</title>
<div class="min-h-screen flex items-center justify-center bg-stone-100 p-8">
  <div class="max-w-sm rounded-2xl bg-white p-6 shadow-lg">
    <p class="text-xs font-semibold uppercase tracking-widest text-orange-600">Seeded</p>
    <h1 class="mt-2 text-2xl font-bold text-stone-900">Compiled on the server</h1>
    <p class="mt-3 text-stone-600">These classes are compiled when the block is saved, so the page loads no Tailwind runtime.</p>
    <button class="mt-5 rounded-full bg-stone-900 px-4 py-2 text-sm font-medium text-white">Does nothing</button>
  </div>
</div>`,
  counter: `<!doctype html>
<title>Script counter</title>
<style>
  body { font: 16px system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #111; color: #eee; }
  button { font: inherit; padding: .6em 1.2em; border-radius: 999px; border: 0; background: #eee; color: #111; }
  #origin { opacity: .6; font-size: 13px; }
</style>
<main style="text-align:center">
  <p id="count" style="font-size:48px;margin:0">0</p>
  <button id="add">Add one</button>
  <p id="origin"></p>
</main>
<script>
  let n = 0;
  document.getElementById("add").onclick = () => {
    document.getElementById("count").textContent = ++n;
  };
  // The sandbox gives the frame an opaque origin, so this reads "null".
  document.getElementById("origin").textContent = "origin: " + window.origin;
</script>`,
  privateNote: `<!doctype html>
<title>Private HTML note</title>
<div class="p-8 font-serif text-lg text-stone-800">
  <p>Only Alice can see this block. Its frame loads through a signed URL.</p>
</div>`,
};

// Distinctive block titles so a search term matches exactly one seed block.
export const BLOCKS = {
  alicePublic: "Quokka sketch",
  alicePrivate: "Quokka secret",
  bobGroup: "Quokka groupthing",
};

// Comments on the alicePublic block: one by the block owner, one by another
// user, so tests can assert delete authorization from both angles.
export const COMMENTS = {
  byAlice: "Alice's own note.",
  byBob: "Bob chiming in.",
};

export const INVITE_CODES = {
  unused: "SEEDAAAA",
  used: "SEEDBBBB",
};

// ---------------------------------------------------------------------------
// Bulk filler data — a large, self-contained population of extra users,
// channels, members, blocks, and comments so the dev app doesn't look empty.
// It is deliberately kept apart from the alice/bob fixtures above (which the
// test suite asserts on): the bulk users own everything here, their ids live in
// a separate `2000…` range, and the vocabulary below avoids every token the
// tests search for ("design", "photography", "private", "Quokka…") so a bulk
// row can never crowd a fixture out of a capped/ordered query. Bulk rows are
// timestamped in the past so recency-ordered feeds still surface fixtures first.
// None of this is exported — tests never depend on it.
// ---------------------------------------------------------------------------
const BULK_USER_COUNT = 60;

// Deterministic bulk users (no RNG in their identity, so cleanup can delete a
// prior run's rows by the same ids). Ids sit in the 2000… range, clear of the
// 1000… fixtures.
function bulkUsers(): SeedUser[] {
  return Array.from({ length: BULK_USER_COUNT }, (_, i) => {
    const nn = String(i + 1).padStart(2, "0");
    return {
      id: `20000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      ownerId: `40000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      name: `Seed Member ${nn}`,
      email: `member${nn}@example.test`,
      handle: `member${nn}`,
      about: "",
    };
  });
}

// Word banks, all free of the tokens the tests search for.
const ADJ =
  "Cobalt Amber Verdant Slate Ivory Umber Sable Cerulean Marigold Onyx Russet Teal Saffron Indigo Maroon Pewter Coral Jade Sienna Ochre".split(
    " ",
  );
const NOUN =
  "Archive Studio Gallery Ledger Atlas Almanac Compendium Registry Anthology Portfolio Cabinet Vault Index Journal Catalog Dossier Folio Miscellany Scrapbook Assembly".split(
    " ",
  );
const TAGS =
  "mood texture form palette grid motion matter signal layer tone surface rhythm scale weight contrast".split(
    " ",
  );
const SENTENCES = [
  "A quiet study in light and shade.",
  "Fragments worth returning to.",
  "Textures pulled from everywhere.",
  "Something about the shape of it.",
  "Kept for later, for no reason.",
  "Colors that sit well together.",
  "An idea only half-formed.",
  "Loose threads and loose ends.",
];
const URLS = [
  "https://example.com",
  "https://example.org",
  "https://example.net",
  "https://placeholder.test",
  "https://sample.example",
  "https://demo.example",
];
const ABOUTS = [
  "Curating quietly.",
  "Building things.",
  "Here for the archive.",
  "Assembling ideas.",
  "Making and collecting.",
  "Long-time lurker.",
];
const COMMENT_BODIES = [
  "Love this.",
  "Great find.",
  "Adding to my list.",
  "Where's this from?",
  "So good.",
  "Reminds me of something.",
  "Bookmarking this.",
  "Nice one.",
];

// Every user id the seed owns: the named fixtures plus the bulk members. The
// seed deletes and re-inserts exactly these, and the preview boot seed
// (scripts/seed-preview.ts) treats any other user as real data to keep.
export function seedUserIds(): string[] {
  return [...Object.values(USERS).map((u) => u.id), ...bulkUsers().map((u) => u.id)];
}

export async function seed(): Promise<void> {
  const bulk = bulkUsers();
  const userIds = seedUserIds();

  // A small deterministic RNG (reset every call) so bulk data is varied but
  // reproducible within a run and never touches Math.random.
  let rngState = 0x9e3779b9 >>> 0;
  const rand = () => {
    rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0;
    return rngState / 0x100000000;
  };
  const pick = <T>(a: T[]): T => a[Math.floor(rand() * a.length)];
  const randInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const chance = (p: number) => rand() < p;
  const sampleN = <T>(a: T[], n: number): T[] => {
    const pool = [...a];
    const out: T[] = [];
    for (let i = 0; i < n && pool.length > 0; i++) {
      out.push(pool.splice(Math.floor(rand() * pool.length), 1)[0]);
    }
    return out;
  };
  const EPOCH = new Date("2025-01-01T00:00:00Z").getTime();
  const pastDate = () => new Date(EPOCH + randInt(0, 330) * 86_400_000 + randInt(0, 86_399) * 1000);

  // Clear prior seed rows. Deleting the users cascades to their profiles,
  // channels (→ columns, members, comments), and redemptions; invite codes are
  // set-null on user delete, so drop them explicitly first (by creator, which
  // covers both the fixture codes and the generated invite tree — that delete
  // cascades their redemptions).
  await db.delete(inviteCode).where(inArray(inviteCode.created_by, userIds));
  await db.delete(user).where(inArray(user.id, userIds));
  // A group's owner row hangs off no user, so the cascade above never reaches
  // it. Delete it by id, which takes the group, its roster and its channels.
  await db.delete(owner).where(
    inArray(
      owner.id,
      Object.values(GROUPS).map((g) => g.id),
    ),
  );
  await db.delete(owner).where(inArray(owner.handle, SCRATCH_GROUP_HANDLES));

  await db.insert(user).values(
    [...Object.values(USERS), ...bulk].map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      emailVerified: true,
      // Alice is the instance admin, mirroring the first-user promotion in
      // lib/auth.ts so tests have a known admin and a known non-admin (bob).
      is_admin: u.id === USERS.alice.id,
    })),
  );
  // Instance settings singleton (limits unset = unlimited). Idempotent across
  // re-seeds; not user-scoped, so the cleanup above leaves it alone.
  await db.insert(appSettings).values({ id: 1 }).onConflictDoNothing();

  // Credential logins for the two fixture users so `make dev` can actually sign
  // in — both use the password "password". Hashed with Better Auth's own hasher
  // so the login flow verifies them. The account rows cascade with the user on
  // re-seed (deleted above), so no separate cleanup is needed.
  const passwordHash = await (await auth.$context).password.hash("password");
  await db.insert(account).values(
    [USERS.alice, USERS.bob].map((u) => ({
      accountId: u.id,
      providerId: "credential",
      userId: u.id,
      password: passwordHash,
    })),
  );
  // The handle/avatar/bio live on `owner`; user_profile is the notification
  // settings row beside it. Both are written for every seeded person, which is
  // the pairing createUserProfile guarantees at onboarding.
  await db.insert(owner).values(
    Object.values(USERS).map((u) => ({
      id: u.ownerId,
      kind: "user" as const,
      handle: u.handle,
      about: u.about,
      user_id: u.id,
    })),
  );
  await db.insert(owner).values(
    bulk.map((u) => ({
      id: u.ownerId,
      kind: "user" as const,
      handle: u.handle,
      about: pick(ABOUTS),
      user_id: u.id,
    })),
  );
  await db
    .insert(userProfile)
    .values([...Object.values(USERS), ...bulk].map((u) => ({ user_id: u.id })));

  // One unused single-use code, and one already redeemed by bob.
  await db.insert(inviteCode).values([
    {
      code: INVITE_CODES.unused,
      created_by: USERS.alice.id,
      max_uses: 1,
      uses: 0,
      note: "Unused seed invite",
    },
    {
      code: INVITE_CODES.used,
      created_by: USERS.alice.id,
      max_uses: 1,
      uses: 1,
      note: "Redeemed by bob",
    },
  ]);
  await db.insert(inviteRedemption).values({ code: INVITE_CODES.used, user_id: USERS.bob.id });

  // An invite subtree over the bulk members so the /users network graph has a
  // realistic cluster to draw: the first bulk member roots it, and every later
  // member redeems a code minted by an earlier bulk member — one connected
  // component, one redemption per invitee (respecting unique(user_id)).
  //
  // The fixture users alice/bob are deliberately NOT inviters here. Their invite
  // state is pinned by the explicit fixtures above (alice minted two codes and
  // invited only bob; bob minted none), and the invite tests assert exactly
  // that — pulling them into this pool would break those invariants.
  const treeCodes: (typeof inviteCode.$inferInsert)[] = [];
  const treeRedemptions: (typeof inviteRedemption.$inferInsert)[] = [];
  bulk.forEach((member, i) => {
    if (i === 0) return; // first bulk member roots the subtree; redeems nothing
    const inviter = bulk[randInt(0, i - 1)]; // any strictly-earlier bulk member
    const code = `TREESEED${String(i + 1).padStart(4, "0")}`;
    treeCodes.push({
      code,
      created_by: inviter.id,
      max_uses: 1,
      uses: 1,
      note: "Seed invite tree",
    });
    treeRedemptions.push({ code, user_id: member.id });
  });
  await db.insert(inviteCode).values(treeCodes);
  await db.insert(inviteRedemption).values(treeRedemptions);

  const [aliceDesign] = await db
    .insert(channel)
    .values({
      title: CHANNELS.aliceDesign.title,
      owned_by: USERS.alice.ownerId,
      access: "public",
      tags: CHANNELS.aliceDesign.tags,
    })
    .returning();
  const [alicePrivate] = await db
    .insert(channel)
    .values({
      title: CHANNELS.alicePrivate.title,
      owned_by: USERS.alice.ownerId,
      access: "private",
      tags: CHANNELS.alicePrivate.tags,
    })
    .returning();
  const [aliceOpen] = await db
    .insert(channel)
    .values({
      title: CHANNELS.aliceOpen.title,
      owned_by: USERS.alice.ownerId,
      access: "open",
      tags: CHANNELS.aliceOpen.tags,
    })
    .returning();
  await db.insert(channel).values({
    title: CHANNELS.bobPhoto.title,
    owned_by: USERS.bob.ownerId,
    access: "public",
    tags: CHANNELS.bobPhoto.tags,
  });
  const [bobGroup] = await db
    .insert(channel)
    .values({
      title: CHANNELS.bobGroup.title,
      owned_by: USERS.bob.ownerId,
      access: "private",
      tags: CHANNELS.bobGroup.tags,
    })
    .returning();
  // Alice is an invited member of bob's private group.
  await db.insert(channelMember).values({ channel_id: bobGroup.id, user_id: USERS.alice.id });

  // A group: alice owns it, bob is a plain member. Its two channels belong to
  // the group's owner row, not to either of them, which is what the group tests
  // read — a member contributing to a channel nobody personally owns.
  await db.insert(owner).values({
    id: GROUPS.studio.id,
    kind: "group",
    handle: GROUPS.studio.handle,
  });
  await db
    .insert(group)
    .values({ owner_id: GROUPS.studio.id, name: GROUPS.studio.name, created_by: USERS.alice.id });
  await db.insert(groupMember).values([
    { group_id: GROUPS.studio.id, user_id: USERS.alice.id, role: "owner" },
    { group_id: GROUPS.studio.id, user_id: USERS.bob.id, role: "member" },
  ]);
  await db.insert(channel).values([
    {
      title: GROUP_CHANNELS.studioPublic.title,
      owned_by: GROUPS.studio.id,
      access: "public",
      tags: GROUP_CHANNELS.studioPublic.tags,
    },
    {
      title: GROUP_CHANNELS.studioPrivate.title,
      owned_by: GROUPS.studio.id,
      access: "private",
      tags: GROUP_CHANNELS.studioPrivate.tags,
    },
  ]);

  // Blocks in Alice's public channel, plus one in her private channel so tests
  // can assert cross-user search never surfaces private blocks. The titles use
  // distinctive tokens (BLOCKS) so a search matches exactly one.
  const [alicePublicBlock] = await db
    .insert(column)
    .values([
      {
        type: "text",
        title: BLOCKS.alicePublic,
        text: "Something worth keeping.",
        created_by: USERS.alice.id,
        channel_id: aliceDesign.id,
        tags: [],
      },
      {
        type: "url",
        title: "A link",
        url: "https://example.com",
        created_by: USERS.alice.id,
        channel_id: aliceDesign.id,
        tags: ["ref"],
      },
      {
        type: "text",
        title: BLOCKS.alicePrivate,
        text: "For my eyes only.",
        created_by: USERS.alice.id,
        channel_id: alicePrivate.id,
        tags: [],
      },
      {
        type: "text",
        title: "Open board block",
        text: "Anyone can add here.",
        created_by: USERS.alice.id,
        channel_id: aliceOpen.id,
        tags: [],
      },
      {
        type: "text",
        title: BLOCKS.bobGroup,
        text: "Members only, but searchable to them.",
        created_by: USERS.bob.id,
        channel_id: bobGroup.id,
        tags: [],
      },
    ])
    .returning();

  // Comments on Alice's public block, one from each user.
  await db.insert(comment).values([
    { column_id: alicePublicBlock.id, author_id: USERS.alice.id, body: COMMENTS.byAlice },
    { column_id: alicePublicBlock.id, author_id: USERS.bob.id, body: COMMENTS.byBob },
  ]);

  // HTML blocks. Inserted directly, so they skip the save path: the Tailwind
  // CSS compiles on first view, and the card pictures are captured below.
  const [aliceHtml] = await db
    .insert(channel)
    .values({
      title: CHANNELS.aliceHtml.title,
      owned_by: USERS.alice.ownerId,
      access: "public",
      tags: CHANNELS.aliceHtml.tags,
    })
    .returning();
  const htmlBlocks = await db
    .insert(column)
    .values([
      {
        type: "html",
        title: "Tailwind card",
        text: HTML_SOURCES.tailwindCard,
        created_by: USERS.alice.id,
        channel_id: aliceHtml.id,
        tags: [],
      },
      {
        type: "html",
        title: "Script counter",
        text: HTML_SOURCES.counter,
        created_by: USERS.alice.id,
        channel_id: aliceHtml.id,
        tags: [],
      },
      {
        type: "html",
        title: "Private HTML note",
        text: HTML_SOURCES.privateNote,
        created_by: USERS.alice.id,
        channel_id: alicePrivate.id,
        tags: [],
      },
    ])
    .returning({ id: column.id });
  if (process.env.NODE_ENV === "test") {
    // No Chromium in the test suite: the empty row a failed capture leaves, so
    // nothing polls for a picture.
    await db
      .insert(screenshot)
      .values(
        htmlBlocks.map((b) => ({
          url: htmlPreviewKey(b.id),
          image_url: null,
          title: "",
          description: "",
        })),
      )
      .onConflictDoNothing();
  } else {
    const { captureHtmlBlockNow } = await import("@/lib/colosseum/screenshot");
    for (const b of htmlBlocks) await captureHtmlBlockNow(b.id, USERS.alice.id);
  }

  // -------------------------------------------------------------------------
  // Bulk world: many channels across all access modes, each with members,
  // blocks, and comments, all owned by the bulk users (never alice/bob).
  // -------------------------------------------------------------------------
  const ACCESS = ["public", "public", "public", "open", "private", "private"] as const;
  // `userId` rather than an owner id: everything derived from a spec — the
  // member roster, the block authors, the commenters — is a person.
  type Spec = { userId: string; access: (typeof ACCESS)[number]; memberIds: string[] };

  const channelValues: (typeof channel.$inferInsert)[] = [];
  const specs: Spec[] = [];
  for (const u of bulk) {
    for (let c = 0; c < randInt(1, 6); c++) {
      const access = pick([...ACCESS]);
      channelValues.push({
        title: `${pick(ADJ)} ${pick(NOUN)}`,
        description: chance(0.6) ? pick(SENTENCES) : null,
        owned_by: u.ownerId,
        access,
        tags: sampleN(TAGS, randInt(0, 3)),
        created_at: pastDate(),
      });
      specs.push({ userId: u.id, access, memberIds: [] });
    }
  }

  const channelRows: (typeof channel.$inferSelect)[] = [];
  for (let i = 0; i < channelValues.length; i += 500) {
    channelRows.push(
      ...(await db
        .insert(channel)
        .values(channelValues.slice(i, i + 500))
        .returning()),
    );
  }

  // Members for public + private channels (open channels let anyone add, so a
  // roster is moot there). Records the chosen ids on the spec for block/comment
  // authorship below.
  const memberValues: (typeof channelMember.$inferInsert)[] = [];
  channelRows.forEach((row, i) => {
    const spec = specs[i];
    if (spec.access === "open") return;
    const others = bulk.filter((u) => u.id !== spec.userId);
    spec.memberIds = sampleN(others, randInt(0, 8)).map((u) => u.id);
    for (const uid of spec.memberIds) {
      memberValues.push({ channel_id: row.id, user_id: uid, created_at: pastDate() });
    }
  });
  for (let i = 0; i < memberValues.length; i += 1000) {
    await db.insert(channelMember).values(memberValues.slice(i, i + 1000));
  }

  // Blocks. Authors are whoever may contribute: anyone for open channels, the
  // owner + members otherwise. `columnSpecIdx` keeps each block's channel spec so
  // comment authorship can respect who's allowed to read it.
  const columnValues: (typeof column.$inferInsert)[] = [];
  const columnSpecIdx: number[] = [];
  channelRows.forEach((row, i) => {
    const spec = specs[i];
    const authors =
      spec.access === "open" ? bulk.map((u) => u.id) : [spec.userId, ...spec.memberIds];
    for (let k = 0; k < randInt(3, 40); k++) {
      const isText = chance(0.5);
      columnValues.push({
        type: isText ? "text" : "url",
        title: chance(0.5) ? `${pick(ADJ)} ${pick(NOUN)}` : null,
        text: isText ? pick(SENTENCES) : null,
        url: isText ? null : `${pick(URLS)}/${randInt(1, 9999)}`,
        created_by: pick(authors),
        channel_id: row.id,
        tags: sampleN(TAGS, randInt(0, 2)),
        created_at: pastDate(),
      });
      columnSpecIdx.push(i);
    }
  });

  const columnRows: (typeof column.$inferSelect)[] = [];
  for (let i = 0; i < columnValues.length; i += 500) {
    columnRows.push(
      ...(await db
        .insert(column)
        .values(columnValues.slice(i, i + 500))
        .returning()),
    );
  }

  // Comments on a subset of blocks, authored by someone who can read them.
  const commentValues: (typeof comment.$inferInsert)[] = [];
  columnRows.forEach((col, j) => {
    if (!chance(0.3)) return;
    const spec = specs[columnSpecIdx[j]];
    const commenters =
      spec.access === "private" ? [spec.userId, ...spec.memberIds] : bulk.map((u) => u.id);
    if (commenters.length === 0) return;
    for (let x = 0; x < randInt(1, 3); x++) {
      commentValues.push({
        column_id: col.id,
        author_id: pick(commenters),
        body: pick(COMMENT_BODIES),
        created_at: pastDate(),
      });
    }
  });
  for (let i = 0; i < commentValues.length; i += 1000) {
    await db.insert(comment).values(commentValues.slice(i, i + 1000));
  }

  console.log(
    `Bulk: ${bulk.length} users, ${channelRows.length} channels, ${memberValues.length} memberships, ${columnRows.length} blocks, ${commentValues.length} comments.`,
  );
}

if (import.meta.main) {
  await seed();
  console.log("Seeded fixtures for", Object.keys(USERS).join(", "));
  process.exit(0);
}
