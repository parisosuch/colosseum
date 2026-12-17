// MCP server exposing channels and blocks as tools (docs/mcp.md), so an MCP
// client (Claude Desktop, Claude Code, etc.) can manage them. Runs in-process
// as a Next.js route handler — same deploy as the rest of the app, no
// separate process — and calls the same data-access layer the REST API
// (app/api/v1, docs/api.md) uses, under the same token-based auth.
import { NextResponse } from "next/server";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { z } from "zod";

import {
  ApiAuth,
  attachPreview,
  attachPreviews,
  authorizeBlockWrite,
  authorizeChannelContribute,
  authorizeChannelManage,
  authorizeChannelRead,
  addGroupMemberFor,
  addMemberFor,
  adminDeleteBlock,
  adminDeleteChannel,
  authorizeAdmin,
  copyBlock,
  createFileBlock,
  createShareLinkFor,
  createGroupFor,
  createInviteCodeFor,
  deleteGroupFor,
  createCommentFor,
  deleteCommentFor,
  leaveChannel,
  listCommentsFor,
  listApiTokensFor,
  listGroupMembersFor,
  listMembersFor,
  listShareLinksFor,
  moveBlock,
  nestChannel,
  parseAccess,
  removeGroupMemberFor,
  removeMemberFor,
  reorderBlock,
  resolveApiToken,
  revokeApiTokenFor,
  revokeInviteCodeFor,
  revokeShareLinkFor,
  setGroupRoleFor,
  transferChannelFor,
  transferGroupOwnershipFor,
  updateGroupFor,
  withChannelUrl,
  withChannelUrls,
} from "@/lib/colosseum/api-auth";
import {
  Channel,
  createChannel,
  searchChannels,
  deleteChannel,
  getChannel,
  getViewerChannels,
  getVisibleOwnerChannels,
  updateChannel,
  viewerScope,
} from "@/lib/colosseum/channel";
import { getOwnerByHandle, resolveCreateOwner } from "@/lib/colosseum/owner";
import {
  assertColumnQuota,
  getAppSettings,
  getColumnQuota,
  getInviteQuota,
  listUsers,
  redactSettings,
  setUserAdmin,
  setUserBanned,
  setUserLimits,
  updateAppSettings,
} from "@/lib/colosseum/admin";
import { getMyInviteCodes } from "@/lib/colosseum/invite";
import { isHandleAvailable, updateProfile } from "@/lib/colosseum/profile";
import {
  HandleTakenError,
  getUserProfile,
  normalizeHandle,
  searchProfiles,
  validateHandle,
} from "@/lib/colosseum/user";
import { listUserGroups } from "@/lib/colosseum/group";
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  setEmailNotificationPref,
  unreadNotificationCount,
  type NotificationType,
} from "@/lib/colosseum/notification";
import {
  Column,
  deleteColumn,
  getChannelColumnCount,
  getChannelColumns,
  getColumn,
  searchColumns,
  updateColumn,
  updateColumnTags,
  uploadImageColumn,
  uploadTextColumn,
  uploadURLColumn,
} from "@/lib/colosseum/column";
import { putImageBlobFromUrl } from "@/lib/colosseum/blob";
import {
  createHtmlBlock,
  htmlBlockAllowedOrigins,
  updateHtmlBlock,
} from "@/lib/colosseum/html-block";
import { triggerScreenshotCapture } from "@/lib/colosseum/screenshot";
import { ingestUrlColumn } from "@/lib/colosseum/ingest";
import { parseColosseumLink } from "@/lib/colosseum/resolve";
import { normalizeTags } from "@/lib/tags";
import { SEARCH_LIMIT } from "@/lib/utils";
import { logError } from "@/lib/log";

export const runtime = "nodejs";

// A denial from authorizeChannelRead/Write is a NextResponse (the shape the
// REST API returns directly). Tool handlers can't return a NextResponse, so
// turn it into the same message as a thrown error instead — asTool below
// converts that into an MCP tool error.
async function denialToError(denial: NextResponse): Promise<Error> {
  const body = (await denial.json()) as { error?: string };
  return new Error(body.error ?? "Request denied.");
}

async function requireChannel(
  userId: string,
  channelId: number,
  access: "read" | "contribute" | "manage",
): Promise<Channel> {
  const channel = await getChannel(channelId);
  const denial =
    access === "read"
      ? await authorizeChannelRead(channel, userId)
      : access === "contribute"
        ? await authorizeChannelContribute(channel, userId)
        : await authorizeChannelManage(channel, userId);
  if (denial) throw await denialToError(denial);
  return channel!;
}

async function requireBlock(
  userId: string,
  blockId: number,
  access: "read" | "write",
): Promise<Column> {
  // The block is used for authorization and then returned as an API payload,
  // neither of which renders the markdown.
  const block = await getColumn(blockId, { html: false });
  if (!block) throw new Error("Not found.");
  const channel = await getChannel(block.channel_id);
  const denial =
    access === "read"
      ? await authorizeChannelRead(channel, userId)
      : await authorizeBlockWrite(channel, block, userId);
  if (denial) throw await denialToError(denial);
  return block;
}

// Wraps a tool handler so thrown errors (denials, validation, DB failures)
// become MCP tool errors instead of crashing the server.
function asTool<T>(fn: (args: T, auth: ApiAuth) => Promise<unknown>) {
  return async (args: T, extra: { authInfo?: AuthInfo }) => {
    const auth = extra.authInfo?.extra?.auth as ApiAuth | undefined;
    if (!auth) {
      return {
        content: [{ type: "text" as const, text: "Not authenticated." }],
        isError: true,
      };
    }
    try {
      const result = await fn(args, auth);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (err) {
      return {
        content: [
          { type: "text" as const, text: err instanceof Error ? err.message : String(err) },
        ],
        isError: true,
      };
    }
  };
}

// Fields a block PATCH may set, by block type. title/description apply to any.
// Mirrors EDITABLE_BY_TYPE in app/api/v1/blocks/[id]/route.ts.
const EDITABLE_BY_TYPE: Record<string, string[]> = {
  text: ["title", "description", "text"],
  url: ["title", "description", "url"],
  image: ["title", "description", "image"],
  // The stored file isn't replaceable in place — a new one is a new block — so
  // these carry only the fields every type has. Without an entry at all they
  // would fall back to the same pair, but silently, and a reader would have to
  // know that to trust it.
  pdf: ["title", "description"],
  video: ["title", "description"],
  // `html` goes through updateHtmlBlock, not this list's plain write.
  html: ["title", "description"],
};

// Every block result carries these, and agents otherwise guess the route, often
// with the creator's handle where the channel owner's belongs.
const BLOCK_LINKS =
  "Every block result carries `page_url`, the absolute link to the block's " +
  "page, and `full_page_url`, the full-screen view of an html block (null " +
  "for other types). Use these to link someone to a block; don't build the " +
  "URL yourself. A url block's `url` is the page it points at, not its own.";

// What create_block and update_block tell an agent about writing an html
// block, so the page it writes renders. It names the CDNs this instance
// allows, which a hoster can change.
function htmlBlockGuide(): string {
  const origins = htmlBlockAllowedOrigins();
  const cdns = origins.length
    ? `Scripts, stylesheets, fonts and fetch() may load only from ${origins.join(", ")}.`
    : "Scripts, stylesheets, fonts and fetch() can't load anything from other origins.";
  return (
    "An html block is a page you write, up to 1 MB: a full document " +
    "(<!doctype html>...) or a fragment, which gets a minimal <html> shell. " +
    "It runs in a sandboxed iframe with an opaque origin: inline <script> and " +
    "<style> work, forms, popups and alert() work, but cookies, localStorage, " +
    "and calls back to this app don't. " +
    cdns +
    " Images and media load from any https URL. " +
    "Tailwind v4 utility classes work without a <script> tag: they're " +
    "compiled on the server when the block is saved. No eval or new " +
    "Function, so libraries that compile at runtime (Babel standalone) won't " +
    "run. The title defaults to the document's <title>. Link someone to the " +
    "page with the block's `full_page_url`, which opens it full-screen. The " +
    "result also carries " +
    "`tailwind_error`: null when the classes compiled, otherwise the " +
    "compiler's message. The block is saved either way, so fix the source " +
    "and update it."
  );
}

const handler = createMcpHandler(
  (server) => {
    server.registerTool(
      "list_channels",
      {
        description:
          "List your Colosseum channels, including those owned by groups you're " +
          "in. Each carries the `handle` its link lives under.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, { userId }) => ({
        channels: await withChannelUrls(await getViewerChannels(await viewerScope(userId))),
      })),
    );

    server.registerTool(
      "resolve",
      {
        description:
          "Turn a Colosseum link, or a bare handle, into the ids everything " +
          "else takes. Accepts a full URL, a host/path, a /path, or just a " +
          "handle. Use it whenever you are handed a link — every other tool " +
          "is addressed by numeric id, and list_channels only returns your " +
          "own. A private channel resolves to not-found unless you can read it.",
        inputSchema: { query: z.string() },
      },
      asTool(async ({ query }: { query: string }, { userId }) => {
        const link = parseColosseumLink(query);
        if (!link) throw new Error("Not a Colosseum link or handle.");

        const owner = await getOwnerByHandle(link.handle);
        if (!owner) throw new Error("Not found.");

        const result: Record<string, unknown> = {
          owner: { handle: owner.handle, kind: owner.kind, about: owner.about },
        };
        if (link.channelId !== undefined) {
          result.channel = await withChannelUrl(
            await requireChannel(userId, link.channelId, "read"),
          );
          if (link.blockId !== undefined) {
            const block = await getColumn(link.blockId, { html: false });
            // Must be in the channel the link named; one that isn't is as good
            // as missing, and saying otherwise would confirm it exists.
            if (!block || block.channel_id !== link.channelId) throw new Error("Not found.");
            result.block = await attachPreview(block);
          }
        }
        return result;
      }),
    );

    server.registerTool(
      "list_owner_channels",
      {
        description:
          "The channels under a handle — a person's or a group's — whether or " +
          "not you own it, scoped to what you can see. list_channels returns " +
          "only your own; this is how you read anyone else's.",
        inputSchema: { handle: z.string() },
      },
      asTool(async ({ handle }: { handle: string }, { userId }) => {
        const owner = await getOwnerByHandle(handle);
        if (!owner) throw new Error("Not found.");
        return {
          owner: { handle: owner.handle, kind: owner.kind, about: owner.about },
          channels: await withChannelUrls(
            (await getVisibleOwnerChannels(owner.id, await viewerScope(userId))).map((c) => ({
              ...c,
              handle: owner.handle,
            })),
          ),
        };
      }),
    );

    server.registerTool(
      "search",
      {
        description:
          "Find people, channels and blocks matching a query, under your own " +
          "visibility — public things plus what you own or belong to. Use it " +
          "instead of listing channels and matching client-side: that pulls " +
          "most of a collection into the conversation to find one link. " +
          "`limit` is per kind, up to 50. To read a whole channel rather than " +
          "find something in it, page list_blocks.",
        inputSchema: {
          query: z.string(),
          limit: z.number().int().positive().max(50).optional(),
        },
      },
      asTool(async ({ query, limit }: { query: string; limit?: number }, { userId }) => {
        if (!query.trim()) throw new Error("`query` is required.");
        const n = limit ?? SEARCH_LIMIT;
        const viewer = await viewerScope(userId);
        const [profiles, channels, columns] = await Promise.all([
          searchProfiles(query, n),
          searchChannels(viewer, query, n),
          searchColumns(viewer, query, n),
        ]);
        return {
          profiles,
          channels: await withChannelUrls(channels),
          blocks: await attachPreviews(columns),
        };
      }),
    );

    server.registerTool(
      "whoami",
      {
        description:
          "The account this token belongs to: its `handle`, what its profile " +
          "shows, and its block allowance. Use it to name yourself — every " +
          "other tool is addressed by channel id or by a group handle from " +
          "list_groups — and to check `blocks` before adding a batch, since " +
          "create_block refuses once `used` reaches `limit`.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, { userId }) => {
        const [profile, blocks] = await Promise.all([
          getUserProfile(userId),
          getColumnQuota(userId),
        ]);
        if (!profile) throw new Error("This account has not finished onboarding.");
        return {
          me: {
            handle: profile.handle,
            about: profile.about,
            avatar_url: profile.avatar_url,
            created_at: profile.created_at,
            // What create_block will refuse on, before it refuses. A null
            // limit is unlimited.
            blocks: { used: blocks.used, limit: blocks.limit },
          },
        };
      }),
    );

    server.registerTool(
      "update_profile",
      {
        description:
          "Edit your own profile: `handle`, `about` (the bio), and `avatar` " +
          "as a URL the server fetches. Changing your handle changes every " +
          "link to you, since a profile lives at /{handle} — check " +
          "check_handle first. Nothing here touches anyone else's account.",
        inputSchema: {
          handle: z.string().optional(),
          about: z.string().optional(),
          avatar: z.string().optional(),
        },
      },
      asTool(async (args: { handle?: string; about?: string; avatar?: string }, { userId }) => {
        const updates: { handle?: string; about?: string; avatar_url?: string } = {};
        if (args.handle !== undefined) {
          const handle = normalizeHandle(args.handle);
          const invalid = validateHandle(handle);
          if (invalid) throw new Error(invalid);
          updates.handle = handle;
        }
        if (args.about !== undefined) updates.about = args.about;

        const previous = await getUserProfile(userId);
        if (!previous) throw new Error("This account has not finished onboarding.");

        if (args.avatar?.trim()) {
          // Public scope: an avatar shows wherever the account is named.
          updates.avatar_url = await putImageBlobFromUrl(args.avatar.trim(), userId, "public");
        }
        if (Object.keys(updates).length === 0) {
          throw new Error("Nothing to update. Allowed: handle, about, avatar.");
        }

        try {
          const profile = await updateProfile(userId, previous, updates);
          return {
            me: {
              handle: profile.handle,
              about: profile.about,
              avatar_url: profile.avatar_url,
              created_at: profile.created_at,
            },
          };
        } catch (e) {
          if (e instanceof HandleTakenError) throw new Error("That handle is already taken.");
          throw e;
        }
      }),
    );

    server.registerTool(
      "check_handle",
      {
        description:
          "Whether a handle is free to claim. `available: null` means it isn't " +
          "a valid handle at all, which is a different answer from taken. " +
          "People and groups share one namespace, so a handle a group holds is " +
          "not available to you.",
        inputSchema: { handle: z.string() },
      },
      asTool(async ({ handle }: { handle: string }) => {
        const available = await isHandleAvailable(handle);
        return available === null
          ? { available: null, reason: "Not a valid handle." }
          : { available };
      }),
    );

    server.registerTool(
      "list_notifications",
      {
        description:
          "What has happened to your account: comments on your blocks, " +
          "mentions of you, channels of yours nested elsewhere, and channels " +
          "you were added to. `unreadOnly` narrows it; `before` pages back " +
          "using the `at` of the last one you saw. `unread` in the result is " +
          "the whole count, not the page's.",
        inputSchema: {
          before: z.string().optional(),
          unreadOnly: z.boolean().optional(),
        },
      },
      asTool(
        async ({ before, unreadOnly }: { before?: string; unreadOnly?: boolean }, { userId }) => {
          const [notifications, unread] = await Promise.all([
            listNotifications(userId, before, { unreadOnly: unreadOnly ?? false }),
            unreadNotificationCount(userId),
          ]);
          return { notifications, unread };
        },
      ),
    );

    server.registerTool(
      "mark_notifications_read",
      {
        description:
          "Mark one notification read by id, or all of them when `id` is " +
          "omitted. Reading the list does not mark anything.",
        inputSchema: { id: z.number().int().optional() },
      },
      asTool(async ({ id }: { id?: number }, { userId }) => {
        if (id === undefined) {
          await markAllNotificationsRead(userId);
          return { markedAll: true };
        }
        // Scoped to you as recipient, so someone else's id matches nothing
        // rather than reporting whether it exists.
        await markNotificationRead(userId, id);
        return { marked: id };
      }),
    );

    server.registerTool(
      "set_email_notification",
      {
        description:
          "Turn email on or off for one kind of notification. The in-app " +
          "notifications keep arriving either way — this only decides whether " +
          "they are also mailed to you.",
        inputSchema: {
          type: z.enum(["comment", "mention", "connect", "member"]),
          enabled: z.boolean(),
        },
      },
      asTool(
        async ({ type, enabled }: { type: NotificationType; enabled: boolean }, { userId }) => ({
          email_notifications: await setEmailNotificationPref(userId, type, enabled),
        }),
      ),
    );

    server.registerTool(
      "list_comments",
      {
        description:
          "What has been said about a block. Visible to anyone who can read " + "the block.",
        inputSchema: { blockId: z.number().int() },
      },
      asTool(async ({ blockId }: { blockId: number }, { userId }) => {
        const result = await listCommentsFor(blockId, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { comments: result };
      }),
    );

    server.registerTool(
      "create_comment",
      {
        description:
          "Leave a comment on a block. Any reader may comment, not just the " +
          "channel's owner. `@handle` in the text notifies that person, but " +
          "only if they can read the channel — a mention never leaks a private " +
          "channel's contents to someone outside it.",
        inputSchema: { blockId: z.number().int(), body: z.string() },
      },
      asTool(async ({ blockId, body }: { blockId: number; body: string }, { userId }) => {
        const result = await createCommentFor(blockId, body, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { comment: result };
      }),
    );

    server.registerTool(
      "delete_comment",
      {
        description:
          "Remove a comment. Its author always may; otherwise the block's " +
          "channel owner may moderate it.",
        inputSchema: { commentId: z.number().int() },
      },
      asTool(async ({ commentId }: { commentId: number }, { userId }) => {
        const denial = await deleteCommentFor(commentId, userId);
        if (denial) throw await denialToError(denial);
        return { deleted: commentId };
      }),
    );

    server.registerTool(
      "list_members",
      {
        description:
          "Who is on a channel's roster. Visible to anyone who can read the " +
          "channel — the channel page shows the same list.",
        inputSchema: { channelId: z.number().int() },
      },
      asTool(async ({ channelId }: { channelId: number }, { userId }) => {
        const result = await listMembersFor(channelId, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { members: result };
      }),
    );

    server.registerTool(
      "add_member",
      {
        description:
          "Add someone to a channel by handle, which is how a private channel " +
          "gets shared. Channel owners only; the person added is notified. " +
          "Adding someone already on the roster changes nothing and sends no " +
          "second notification.",
        inputSchema: { channelId: z.number().int(), handle: z.string() },
      },
      asTool(async ({ channelId, handle }: { channelId: number; handle: string }, { userId }) => {
        const result = await addMemberFor(channelId, handle, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { member: result };
      }),
    );

    server.registerTool(
      "remove_member",
      {
        description:
          "Take someone off a channel's roster, by handle. Channel owners " +
          "only. To give up your own membership use leave_channel instead, " +
          "which any member may do.",
        inputSchema: { channelId: z.number().int(), handle: z.string() },
      },
      asTool(async ({ channelId, handle }: { channelId: number; handle: string }, { userId }) => {
        const denial = await removeMemberFor(channelId, handle, userId);
        if (denial) throw await denialToError(denial);
        return { removed: handle };
      }),
    );

    server.registerTool(
      "create_share_link",
      {
        description:
          "Make an 'anyone with the link' URL for a private channel, or for one " +
          "block in it (blockId). Whoever opens it can read the channel and " +
          "every block in it (or just that block), with comments and members, " +
          "without an account and without being able to change anything. " +
          "Channel managers only. Expires in 30 days unless expiresInDays says " +
          "otherwise; null makes a link that never expires, which works for " +
          "anyone it's forwarded to until someone revokes it, so only do that " +
          "when asked. The returned url holds the token and can't be fetched " +
          "again, so hand it to the user.",
        inputSchema: {
          channelId: z.number().int(),
          blockId: z.number().int().optional(),
          label: z.string().max(100).optional(),
          expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
        },
      },
      asTool(
        async (
          {
            channelId,
            blockId,
            label,
            expiresInDays,
          }: {
            channelId: number;
            blockId?: number;
            label?: string;
            expiresInDays?: number | null;
          },
          { userId },
        ) => {
          const result = await createShareLinkFor(
            channelId,
            { blockId, label, expiresInDays },
            userId,
          );
          if (result instanceof NextResponse) throw await denialToError(result);
          return result;
        },
      ),
    );

    server.registerTool(
      "list_share_links",
      {
        description:
          "List a channel's share links that haven't been revoked, block links " +
          "included, newest first: id, label, block_id (null for a " +
          "whole-channel link), block_label, expires_at (null for never) and " +
          "status (active, expired, or block_moved for a block link whose " +
          "block left the channel). The URLs themselves can't be listed. " +
          "Channel managers only.",
        inputSchema: { channelId: z.number().int() },
      },
      asTool(async ({ channelId }: { channelId: number }, { userId }) => {
        const result = await listShareLinksFor(channelId, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { share_links: result };
      }),
    );

    server.registerTool(
      "revoke_share_link",
      {
        description:
          "Revoke a share link by its id (from list_share_links). It stops " +
          "working on the next request. Channel managers only.",
        inputSchema: { id: z.string() },
      },
      asTool(async ({ id }: { id: string }, { userId }) => {
        const denial = await revokeShareLinkFor(id, userId);
        if (denial) throw await denialToError(denial);
        return { revoked: id };
      }),
    );

    server.registerTool(
      "leave_channel",
      {
        description:
          "Give up your membership of a channel someone else owns. You cannot " +
          "leave one you manage — delete it or hand it on instead.",
        inputSchema: { channelId: z.number().int() },
      },
      asTool(async ({ channelId }: { channelId: number }, { userId }) => {
        const denial = await leaveChannel(channelId, userId);
        if (denial) throw await denialToError(denial);
        return { left: channelId };
      }),
    );

    server.registerTool(
      "list_groups",
      {
        description:
          "List the groups you're in, with your role in each. Use a group's " +
          "`handle` as `owner` on create_channel to make a channel it owns; " +
          "only the owner and admin roles may do that.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, { userId }) => ({
        groups: (await listUserGroups(userId)).map((g) => ({
          handle: g.handle,
          name: g.name,
          about: g.about,
          role: g.role,
        })),
      })),
    );

    server.registerTool(
      "admin_list_users",
      {
        description:
          "Every account on this instance, with its limits and flags. Admins " +
          "only — for anyone else this tool reports not-found rather than " +
          "refusing, so an ordinary token learns nothing about the admin " +
          "surface. Self-hosters are who this is for.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, { userId }) => {
        const admin = await authorizeAdmin(userId);
        if (admin instanceof NextResponse) throw await denialToError(admin);
        return { users: await listUsers() };
      }),
    );

    server.registerTool(
      "admin_update_user",
      {
        description:
          "Ban or unban an account, grant or remove admin, or set its invite " +
          "and block limits (null means unlimited; set both together, since " +
          "they are written as a pair). Admins only. An admin cannot be " +
          "banned and the last admin cannot be demoted. Note a ban does not " +
          "end that user's sessions or revoke their API tokens.",
        inputSchema: {
          userId: z.string(),
          banned: z.boolean().optional(),
          isAdmin: z.boolean().optional(),
          inviteLimit: z.number().int().nonnegative().nullable().optional(),
          columnLimit: z.number().int().nonnegative().nullable().optional(),
        },
      },
      asTool(
        async (
          args: {
            userId: string;
            banned?: boolean;
            isAdmin?: boolean;
            inviteLimit?: number | null;
            columnLimit?: number | null;
          },
          auth,
        ) => {
          const admin = await authorizeAdmin(auth.userId);
          if (admin instanceof NextResponse) throw await denialToError(admin);

          const applied: string[] = [];
          if (args.banned !== undefined) {
            await setUserBanned(args.userId, args.banned);
            applied.push("banned");
          }
          if (args.isAdmin !== undefined) {
            await setUserAdmin(args.userId, args.isAdmin);
            applied.push("is_admin");
          }
          if (args.inviteLimit !== undefined || args.columnLimit !== undefined) {
            if (args.inviteLimit === undefined || args.columnLimit === undefined) {
              throw new Error(
                "Set inviteLimit and columnLimit together — they are written as a pair.",
              );
            }
            await setUserLimits(args.userId, {
              invite_limit: args.inviteLimit,
              column_limit: args.columnLimit,
            });
            applied.push("invite_limit", "column_limit");
          }
          if (applied.length === 0) throw new Error("Nothing to update.");
          return { updated: applied };
        },
      ),
    );

    server.registerTool(
      "admin_get_settings",
      {
        description:
          "This instance's settings: the default per-user invite and block " +
          "limits. Admins only. Mail credentials come back as `__set__` or " +
          "empty rather than their values — you can see whether a provider is " +
          "configured, not what the key is.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, { userId }) => {
        const admin = await authorizeAdmin(userId);
        if (admin instanceof NextResponse) throw await denialToError(admin);
        return { settings: redactSettings(await getAppSettings()) };
      }),
    );

    server.registerTool(
      "admin_set_limits",
      {
        description:
          "Set this instance's default per-user limits, which apply to anyone " +
          "without their own override. null means unlimited. Admins only. " +
          "Email configuration is not settable here — it would mean handing " +
          "secrets over the API and being able to repoint the instance's mail.",
        inputSchema: {
          maxInvitesPerUser: z.number().int().nonnegative().nullable(),
          maxColumnsPerUser: z.number().int().nonnegative().nullable(),
        },
      },
      asTool(
        async (
          args: { maxInvitesPerUser: number | null; maxColumnsPerUser: number | null },
          { userId },
        ) => {
          const admin = await authorizeAdmin(userId);
          if (admin instanceof NextResponse) throw await denialToError(admin);
          // `email` omitted, so the stored block is preserved.
          await updateAppSettings({
            max_invites_per_user: args.maxInvitesPerUser,
            max_columns_per_user: args.maxColumnsPerUser,
          });
          return { settings: redactSettings(await getAppSettings()) };
        },
      ),
    );

    server.registerTool(
      "admin_delete_block",
      {
        description:
          "Remove a block you don't own — moderation. Admins only. A block in " +
          "a private channel reports not-found: moderation covers what is " +
          "public, and being an admin is not a way into someone's private " +
          "collection.",
        inputSchema: { id: z.number().int() },
      },
      asTool(async ({ id }: { id: number }, { userId }) => {
        const denial = await adminDeleteBlock(id, userId);
        if (denial) throw await denialToError(denial);
        return { deleted: id };
      }),
    );

    server.registerTool(
      "admin_delete_channel",
      {
        description:
          "Remove a channel you don't own, and its blocks — moderation. " +
          "Admins only, and a private channel reports not-found.",
        inputSchema: { id: z.number().int() },
      },
      asTool(async ({ id }: { id: number }, { userId }) => {
        const denial = await adminDeleteChannel(id, userId);
        if (denial) throw await denialToError(denial);
        return { deleted: id };
      }),
    );

    server.registerTool(
      "list_invites",
      {
        description:
          "The invite codes you have minted, and your allowance. Colosseum is " +
          "invite-gated, so a code is how someone new gets in. `quota.used` " +
          "counts capacity minted, not people who joined — it moves when you " +
          "create or revoke a code, not when someone signs up with one.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, { userId }) => {
        const [invites, quota] = await Promise.all([
          getMyInviteCodes(userId),
          getInviteQuota(userId),
        ]);
        return { invites, quota };
      }),
    );

    server.registerTool(
      "create_invite",
      {
        description:
          "Mint an invite code. `maxUses` is how many people it will let in " +
          "(default 1) and counts against your allowance in full the moment " +
          "it is created. Check list_invites first if you are near the limit.",
        inputSchema: {
          maxUses: z.number().int().positive().optional(),
          note: z.string().optional(),
        },
      },
      asTool(async ({ maxUses, note }: { maxUses?: number; note?: string }, { userId }) => {
        const result = await createInviteCodeFor(userId, maxUses ?? 1, note ?? null);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { invite: result };
      }),
    );

    server.registerTool(
      "revoke_invite",
      {
        description:
          "Revoke an unused invite code of yours, giving its capacity back. A " +
          "code someone has already used cannot be revoked, and the record of " +
          "who joined through it is never touched.",
        inputSchema: { code: z.string() },
      },
      asTool(async ({ code }: { code: string }, { userId }) => {
        const denial = await revokeInviteCodeFor(code, userId);
        if (denial) throw await denialToError(denial);
        return { revoked: code };
      }),
    );

    server.registerTool(
      "list_api_tokens",
      {
        description:
          "Your API tokens, without their secrets. The one you are using is " +
          "marked `current`. There is no tool to create a token: minting one " +
          "over a token would make revoking it unreliable, so that stays in " +
          "the web app.",
        inputSchema: {},
      },
      asTool(async (_args: Record<string, never>, auth) => ({
        tokens: await listApiTokensFor(auth.userId, auth.tokenId),
      })),
    );

    server.registerTool(
      "revoke_api_token",
      {
        description:
          "Revoke one of your API tokens. Revoking the one marked `current` " +
          "is allowed and is how you hand back your own access — it takes " +
          "effect at once, so every call after it fails to authenticate.",
        inputSchema: { id: z.string() },
      },
      asTool(async ({ id }: { id: string }, auth) => {
        const denial = await revokeApiTokenFor(id, auth.userId);
        if (denial) throw await denialToError(denial);
        return { revoked: id, revokedCurrent: id === auth.tokenId };
      }),
    );

    server.registerTool(
      "create_group",
      {
        description:
          "Start a group: a handle several people share, whose channels belong " +
          "to the group rather than to whoever made them. You become its " +
          "owner. The handle comes from the same pool people's handles do, so " +
          "check_handle first.",
        inputSchema: { handle: z.string(), name: z.string() },
      },
      asTool(async ({ handle, name }: { handle: string; name: string }, { userId }) => {
        const result = await createGroupFor(handle, name, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { group: result };
      }),
    );

    server.registerTool(
      "update_group",
      {
        description:
          "Rename a group or change its blurb. Owner or admin. The handle " +
          "itself is not editable here — it is the group's address, and every " +
          "link to its channels runs through it.",
        inputSchema: {
          handle: z.string(),
          name: z.string().optional(),
          about: z.string().optional(),
        },
      },
      asTool(
        async (
          { handle, name, about }: { handle: string; name?: string; about?: string },
          { userId },
        ) => {
          const updates: { name?: string; about?: string } = {};
          if (name !== undefined) updates.name = name;
          if (about !== undefined) updates.about = about;
          const result = await updateGroupFor(handle, updates, userId);
          if (result instanceof NextResponse) throw await denialToError(result);
          return { group: result };
        },
      ),
    );

    server.registerTool(
      "delete_group",
      {
        description:
          "Delete a group. Owner only. THIS ALSO DELETES EVERY CHANNEL THE " +
          "GROUP OWNS, and their blocks, and cannot be undone — the channels " +
          "belong to the group, so nothing is left holding them. Pass " +
          "`confirm: true` to go ahead. If you are trying to leave a group, " +
          "use remove_group_member on your own handle instead.",
        inputSchema: { handle: z.string(), confirm: z.boolean() },
      },
      asTool(async ({ handle, confirm }: { handle: string; confirm: boolean }, { userId }) => {
        if (!confirm) {
          throw new Error(
            "Deleting a group also deletes every channel it owns. Pass confirm: true if that is what you want.",
          );
        }
        const denial = await deleteGroupFor(handle, userId);
        if (denial) throw await denialToError(denial);
        return { deleted: handle };
      }),
    );

    server.registerTool(
      "list_group_members",
      {
        description: "Who is in a group, and the role each holds. Any member may read it.",
        inputSchema: { handle: z.string() },
      },
      asTool(async ({ handle }: { handle: string }, { userId }) => {
        const result = await listGroupMembersFor(handle, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { members: result };
      }),
    );

    server.registerTool(
      "add_group_member",
      {
        description:
          "Add someone to a group by handle, as `member` (adds blocks to the " +
          "group's channels) or `admin` (also manages those channels and the " +
          "roster). Owner or admin. They are notified. `owner` is not a role " +
          "you can assign — use transfer_group.",
        inputSchema: {
          handle: z.string(),
          memberHandle: z.string(),
          role: z.enum(["member", "admin"]).optional(),
        },
      },
      asTool(
        async (
          args: { handle: string; memberHandle: string; role?: "member" | "admin" },
          { userId },
        ) => {
          const result = await addGroupMemberFor(
            args.handle,
            args.memberHandle,
            args.role ?? "member",
            userId,
          );
          if (result instanceof NextResponse) throw await denialToError(result);
          return { member: result };
        },
      ),
    );

    server.registerTool(
      "set_group_role",
      {
        description:
          "Change a member's role between `member` and `admin`. Owner or " +
          "admin. The owner's own role can't be set here, which is what stops " +
          "a group being left with nobody able to administer it.",
        inputSchema: {
          handle: z.string(),
          memberHandle: z.string(),
          role: z.enum(["member", "admin"]),
        },
      },
      asTool(
        async (
          args: { handle: string; memberHandle: string; role: "member" | "admin" },
          { userId },
        ) => {
          const denial = await setGroupRoleFor(args.handle, args.memberHandle, args.role, userId);
          if (denial) throw await denialToError(denial);
          return { handle: args.memberHandle, role: args.role };
        },
      ),
    );

    server.registerTool(
      "remove_group_member",
      {
        description:
          "Take someone out of a group, or leave it yourself by naming your " +
          "own handle. Removing anyone else takes owner or admin. The owner " +
          "cannot be removed — they transfer the group or delete it.",
        inputSchema: { handle: z.string(), memberHandle: z.string() },
      },
      asTool(
        async ({ handle, memberHandle }: { handle: string; memberHandle: string }, { userId }) => {
          const denial = await removeGroupMemberFor(handle, memberHandle, userId);
          if (denial) throw await denialToError(denial);
          return { removed: memberHandle };
        },
      ),
    );

    server.registerTool(
      "transfer_group",
      {
        description:
          "Hand a group to another of its members. Owner only, and you stop " +
          "being the owner — there is exactly one, and this is the only way it " +
          "changes hands.",
        inputSchema: { handle: z.string(), to: z.string() },
      },
      asTool(async ({ handle, to }: { handle: string; to: string }, { userId }) => {
        const denial = await transferGroupOwnershipFor(handle, to, userId);
        if (denial) throw await denialToError(denial);
        return { group: handle, owner: to };
      }),
    );

    server.registerTool(
      "transfer_channel",
      {
        description:
          "Move a channel to another owner: a group you administer, or back " +
          "to yourself. You must own the channel now. Note that ownership is " +
          "what grants access to a private channel, so this changes who can " +
          "read it; the channel's own member list is left as it is.",
        inputSchema: { channelId: z.number().int(), to: z.string() },
      },
      asTool(async ({ channelId, to }: { channelId: number; to: string }, { userId }) => {
        const result = await transferChannelFor(channelId, to, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { channel: await withChannelUrl(result) };
      }),
    );

    server.registerTool(
      "create_channel",
      {
        description:
          "Create a Colosseum channel. `access`: public (all read; you and " +
          "invited members add), open (all read, anyone adds), private (only you " +
          "and invited members read/add). `owner`: a group handle from " +
          "list_groups to make a channel that group owns; omit for your own.",
        inputSchema: {
          title: z.string(),
          description: z.string().optional(),
          access: z.enum(["public", "open", "private"]).optional(),
          private: z.boolean().optional(),
          owner: z.string().optional(),
        },
      },
      asTool(
        async (
          args: {
            title: string;
            description?: string;
            access?: "public" | "open" | "private";
            private?: boolean;
            owner?: string;
          },
          { userId },
        ) => {
          const title = args.title.trim();
          if (!title) throw new Error("`title` is required.");
          return {
            channel: await withChannelUrl(
              await createChannel({
                title,
                description: args.description,
                access: parseAccess(args, "public"),
                owned_by: await resolveCreateOwner(userId, args.owner),
              }),
            ),
          };
        },
      ),
    );

    server.registerTool(
      "get_channel",
      {
        description:
          "Fetch a channel by id (public or owned). `page_url` is the absolute " +
          "link to the channel's page; use it to link someone to the channel.",
        inputSchema: { id: z.number().int() },
      },
      asTool(async ({ id }: { id: number }, { userId }) => ({
        channel: await withChannelUrl(await requireChannel(userId, id, "read")),
      })),
    );

    server.registerTool(
      "update_channel",
      {
        description: "Update a channel you own. Omitted fields are unchanged.",
        inputSchema: {
          id: z.number().int(),
          title: z.string().optional(),
          description: z.string().optional(),
          access: z.enum(["public", "open", "private"]).optional(),
          private: z.boolean().optional(),
        },
      },
      asTool(
        async (
          args: {
            id: number;
            title?: string;
            description?: string;
            access?: "public" | "open" | "private";
            private?: boolean;
          },
          { userId },
        ) => {
          const channel = await requireChannel(userId, args.id, "manage");
          const title = args.title !== undefined ? args.title.trim() : channel.title;
          if (!title) throw new Error("`title` cannot be empty.");
          return {
            channel: await withChannelUrl(
              await updateChannel(args.id, {
                title,
                description: args.description ?? channel.description,
                access: parseAccess(args, channel.access),
              }),
            ),
          };
        },
      ),
    );

    server.registerTool(
      "delete_channel",
      {
        description: "Delete a channel you own (its blocks cascade).",
        inputSchema: { id: z.number().int() },
      },
      asTool(async ({ id }: { id: number }, { userId }) => {
        await requireChannel(userId, id, "manage");
        await deleteChannel(id);
        return { success: true };
      }),
    );

    server.registerTool(
      "list_blocks",
      {
        description:
          "List a channel's blocks (public or owned), newest first. `limit` " +
          "and `offset` page through them, and `total` is the channel's whole " +
          "count — so a channel bigger than one page can be read to the end " +
          "rather than sampled from the top. An html block's source is left " +
          "out of `text` here; get_block returns it.",
        inputSchema: {
          channelId: z.number().int(),
          limit: z.number().int().positive().optional(),
          offset: z.number().int().nonnegative().optional(),
        },
      },
      asTool(
        async (
          { channelId, limit, offset }: { channelId: number; limit?: number; offset?: number },
          { userId },
        ) => {
          await requireChannel(userId, channelId, "read");
          const [blocks, total] = await Promise.all([
            getChannelColumns(channelId, { limit, offset, html: false }, await viewerScope(userId)),
            getChannelColumnCount(channelId),
          ]);
          return { blocks: await attachPreviews(blocks), total };
        },
      ),
    );

    server.registerTool(
      "nest_channel",
      {
        description:
          "Add a channel as a block inside one of your channels — the " +
          "Are.na-style link. This is the one block type create_block cannot " +
          "make. `linkedChannelId` must be a public or open channel (a private " +
          "one is not found), and cannot be the host itself. You must own the " +
          "host; its owner is notified unless the host is private.",
        inputSchema: { linkedChannelId: z.number().int(), hostChannelId: z.number().int() },
      },
      asTool(
        async (
          { linkedChannelId, hostChannelId }: { linkedChannelId: number; hostChannelId: number },
          { userId },
        ) => {
          const result = await nestChannel(linkedChannelId, hostChannelId, userId);
          if (result instanceof NextResponse) throw await denialToError(result);
          return { block: await attachPreview(result) };
        },
      ),
    );

    server.registerTool(
      "copy_block",
      {
        description:
          "Put a copy of a block in another channel, leaving the original " +
          "where it is. You need only to be able to see the source, and to be " +
          "able to add to the target — so anyone's block from a channel you " +
          "can read may be copied into yours. The copy is a new block with its " +
          "own id and its own media, so deleting either leaves the other whole. " +
          "Use move_block instead to take a block out of where it is.",
        inputSchema: { id: z.number().int(), channelId: z.number().int() },
      },
      asTool(async ({ id, channelId }: { id: number; channelId: number }, { userId }) => {
        const result = await copyBlock(id, channelId, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { block: await attachPreview(result) };
      }),
    );

    server.registerTool(
      "reorder_block",
      {
        description:
          "Place a block in its channel's manual order. `after` is the id of " +
          "the block it should sit behind, or null to put it first. Both must " +
          "be in the same channel. Channel owners only — a reorder rearranges " +
          "everyone's blocks, unlike editing one you added. The anchor is a " +
          "block id rather than a position number, so it stays correct even if " +
          "the channel changed since you listed it.",
        inputSchema: {
          id: z.number().int(),
          after: z.number().int().nullable(),
        },
      },
      asTool(async ({ id, after }: { id: number; after: number | null }, { userId }) => {
        const result = await reorderBlock(id, after, userId);
        if (result instanceof NextResponse) throw await denialToError(result);
        return { block: await attachPreview(result) };
      }),
    );

    server.registerTool(
      "create_block",
      {
        description:
          "Add a block to a channel you can contribute to (one you own, any open " +
          "channel, or a public/private channel you're a member of). Exactly one " +
          "of text/url/image/pdf/video must match `type`, each a URL for the " +
          "server to fetch. A url or html block's preview screenshot " +
          "captures in the background, so it comes back null here — poll get_block " +
          "until `preview` lands: null while capturing, `{ failed: true }` if " +
          "the capture failed, `{ image_url, title }` once it lands. Optional `tags` are alphanumeric with dashes; " +
          "anything else is stripped.\n\n" +
          BLOCK_LINKS +
          "\n\n" +
          "A url is ingested as what it points at: a tweet, a YouTube video or " +
          "channel, a Spotify item, a GitHub repo or account, an Instagram post, " +
          "or a direct image each become that kind of block, with its details " +
          "fetched and stored. Anything else stays a plain link with a " +
          "screenshot. The returned block's `type` says which it became — it is " +
          "often not `url`. Pass `detect: false` to force a plain link block.\n\n" +
          '`type: "html"` takes the page source in `html` and an optional ' +
          "`title`. " +
          htmlBlockGuide(),
        inputSchema: {
          channelId: z.number().int(),
          type: z.enum(["text", "url", "image", "pdf", "video", "html"]),
          text: z.string().optional(),
          html: z.string().optional(),
          title: z.string().optional(),
          url: z.string().optional(),
          image: z.string().optional(),
          pdf: z.string().optional(),
          video: z.string().optional(),
          tags: z.array(z.string()).optional(),
          detect: z.boolean().optional(),
        },
      },
      asTool(
        async (
          args: {
            channelId: number;
            type: "text" | "url" | "image" | "pdf" | "video" | "html";
            text?: string;
            html?: string;
            title?: string;
            url?: string;
            image?: string;
            pdf?: string;
            video?: string;
            tags?: string[];
            detect?: boolean;
          },
          { userId },
        ) => {
          const channel = await requireChannel(userId, args.channelId, "contribute");
          // The same per-user block quota the web app and REST enforce, for
          // every type, with the same message.
          await assertColumnQuota(userId);
          const base = { created_by: userId, channel_id: args.channelId };

          // The three creates funnel into one variable so tags are applied once
          // at the end, rather than repeated down each branch.
          let created: Column;
          // Set for an html block: the Tailwind compile error, or null.
          let tailwindError: string | null | undefined;
          if (args.type === "html") {
            // The save path checks the size cap, the channel and the block
            // quota, and throws the message to report.
            ({ block: created, tailwindError } = await createHtmlBlock({
              userId,
              channelId: args.channelId,
              html: args.html ?? "",
              title: args.title,
            }));
            // Re-read with the source, which a plain read leaves out.
            created = (await getColumn(created.id, { html: false })) ?? created;
          } else if (args.type === "text") {
            if (!args.text?.trim()) throw new Error("`text` is required for a text block.");
            created = await uploadTextColumn({ ...base, text: args.text });
          } else if (args.type === "url") {
            if (!args.url?.trim()) throw new Error("`url` is required for a url block.");
            const url = args.url.trim();
            // A tweet, a YouTube video, a GitHub repo and so on each become
            // their own kind of block, the same as a link pasted into the web
            // app. `detect: false` keeps it a plain link.
            created =
              args.detect === false
                ? await uploadURLColumn({ ...base, text: url })
                : await ingestUrlColumn({
                    url,
                    userId,
                    channelId: args.channelId,
                    channelPrivate: channel.private,
                  });
            // Only a block that stayed a plain link wants a screenshot; the
            // richer types render from data fetched during the ingest.
            // Fire-and-forget, same as the REST create path: the capture is
            // queued and deduped per URL, and the tool result returns now.
            if (created.type === "url") triggerScreenshotCapture(url, userId);
          } else if (args.type === "pdf" || args.type === "video") {
            // A URL the server fetches. A tool call is JSON, and base64 would
            // inflate a 100MB video by a third into the conversation.
            const source = args.type === "pdf" ? args.pdf : args.video;
            if (!source?.trim()) {
              throw new Error(`\`${args.type}\` must be a URL for a ${args.type} block.`);
            }
            const result = await createFileBlock(args.channelId, { url: source.trim() }, userId);
            if (result instanceof NextResponse) throw await denialToError(result);
            created = result;
          } else {
            if (!args.image?.trim())
              throw new Error("`image` (a public image URL) is required for an image block.");
            // Fetch and store the image so it's thumbnailed and self-hosted,
            // rather than persisting a third-party URL that skips compression.
            const image = await putImageBlobFromUrl(
              args.image.trim(),
              userId,
              channel.private ? "private" : "public",
            );
            created = await uploadImageColumn({ ...base, image });
          }

          // The upload helpers take no tags, so this is a second write — the
          // same two steps the web app makes when adding a block and tagging it.
          const tags = args.tags ? normalizeTags(args.tags) : [];
          if (tags.length > 0) {
            await updateColumnTags(created.id, tags);
            created = (await getColumn(created.id, { html: false })) ?? created;
          }
          return {
            block: await attachPreview(created),
            ...(tailwindError !== undefined ? { tailwind_error: tailwindError } : {}),
          };
        },
      ),
    );

    server.registerTool(
      "get_block",
      {
        description: "Fetch a block (visible if its channel is public or owned). " + BLOCK_LINKS,
        inputSchema: { id: z.number().int() },
      },
      asTool(async ({ id }: { id: number }, { userId }) => ({
        block: await attachPreview(await requireBlock(userId, id, "read")),
      })),
    );

    server.registerTool(
      "update_block",
      {
        description:
          "Update a block in a channel you own. Omitted fields are unchanged. " +
          "`tags` replaces the whole list, so pass the tags you want to keep; " +
          "an empty array clears them. Tags are alphanumeric with dashes — " +
          "anything else is stripped.\n\n" +
          "For an html block, `html` replaces the whole page source and " +
          "recaptures its preview in the background, so `preview` reads null " +
          "until the new picture lands; poll get_block for it. " +
          htmlBlockGuide(),
        inputSchema: {
          id: z.number().int(),
          title: z.string().optional(),
          description: z.string().optional(),
          text: z.string().optional(),
          html: z.string().optional(),
          url: z.string().optional(),
          image: z.string().optional(),
          tags: z.array(z.string()).optional(),
        },
      },
      asTool(
        async (
          args: {
            id: number;
            title?: string;
            description?: string;
            text?: string;
            html?: string;
            url?: string;
            image?: string;
            tags?: string[];
          },
          { userId },
        ) => {
          const block = await requireBlock(userId, args.id, "write");
          const html = block.type === "html" ? args.html : undefined;
          const allowed = EDITABLE_BY_TYPE[block.type] ?? ["title", "description"];
          const updates: Record<string, string> = {};
          for (const key of allowed) {
            const value = (args as Record<string, unknown>)[key];
            if (typeof value === "string") updates[key] = value;
          }
          // Tags are a string[] on every type, so they're written separately
          // from the field loop. Presence is what counts — `[]` clears them.
          const tags = args.tags !== undefined ? normalizeTags(args.tags) : null;
          if (Object.keys(updates).length === 0 && tags === null && html === undefined) {
            const extra = block.type === "html" ? ", html" : "";
            throw new Error(
              `No editable fields provided. Allowed: ${allowed.join(", ")}${extra}, tags.`,
            );
          }
          // The source first, so a refused save (size, rate) leaves the rest
          // of the block as it was.
          let tailwindError: string | null | undefined;
          if (html !== undefined) {
            ({ tailwindError } = await updateHtmlBlock({ userId, blockId: args.id, html }));
          }
          if (tags !== null) await updateColumnTags(args.id, tags);

          // An html block is re-read after a write too, because a plain write
          // returns it without its source.
          let written =
            Object.keys(updates).length > 0 ? await updateColumn(args.id, updates) : null;
          if (!written || block.type === "html") {
            written = (await getColumn(args.id, { html: false }))!;
          }
          const updated = await attachPreview(written);
          // A new url means a new preview to capture; skips itself if this URL
          // is already cached.
          if (block.type === "url" && typeof updates.url === "string") {
            triggerScreenshotCapture(updates.url, userId);
          }
          return {
            block: updated,
            ...(tailwindError !== undefined ? { tailwind_error: tailwindError } : {}),
          };
        },
      ),
    );

    server.registerTool(
      "move_block",
      {
        description:
          "Move a block to another channel. You must own both the channel it is " +
          "in and the one it is going to. The block keeps its id, creation time, " +
          "title, description, tags, and any screenshot — unlike recreating it.",
        inputSchema: { id: z.number().int(), channelId: z.number().int() },
      },
      asTool(async ({ id, channelId }: { id: number; channelId: number }, { userId }) => {
        const moved = await moveBlock(id, channelId, userId);
        if (moved instanceof NextResponse) throw await denialToError(moved);
        return { block: await attachPreview(moved) };
      }),
    );

    server.registerTool(
      "delete_block",
      {
        description: "Delete a block in a channel you own.",
        inputSchema: { id: z.number().int() },
      },
      asTool(async ({ id }: { id: number }, { userId }) => {
        await requireBlock(userId, id, "write");
        await deleteColumn(id);
        return { success: true };
      }),
    );
  },
  {},
  {
    basePath: "/api",
    maxDuration: 60,
    disableSse: true,
  },
);

const verifyToken = async (_req: Request, bearerToken?: string): Promise<AuthInfo | undefined> => {
  if (!bearerToken) return undefined;
  try {
    const auth = await resolveApiToken(bearerToken);
    if (!auth) return undefined;
    return { token: bearerToken, clientId: auth.userId, scopes: [], extra: { auth } };
  } catch (e) {
    logError("mcp.auth", "token resolution failed (DB error)", e);
    return undefined;
  }
};

const authHandler = withMcpAuth(handler, verifyToken, { required: true });

export { authHandler as GET, authHandler as POST };
