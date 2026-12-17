# Colosseum MCP Server

Colosseum exposes an [MCP](https://modelcontextprotocol.io) server so an MCP
client (Claude Desktop, Claude Code, Cursor, etc.) can manage your channels
and blocks — "add this link to my reading list," "summarize my design-inspo
channel," and so on.

It's a **remote** MCP server: it runs in-process as part of the Next.js app
(`app/api/[transport]/route.ts`), using the
[Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#streamable-http)
transport. There's nothing extra to deploy — if you can reach your Colosseum
instance, you can reach its MCP server. Self-hosting via the included
[`Dockerfile`](../Dockerfile) gets you MCP for free, with no extra container
or process.

## Connecting a client

1. Create a token under **Settings → API tokens**. The plaintext is shown
   once — store it somewhere safe.
2. Point your MCP client at `https://your-host/api/mcp` with that token as a
   bearer token. The exact config shape depends on the client:

**Claude Code** (`claude mcp add` or `.mcp.json`):

```json
{
  "mcpServers": {
    "colosseum": {
      "type": "http",
      "url": "https://your-host/api/mcp",
      "headers": {
        "Authorization": "Bearer clsm_..."
      }
    }
  }
}
```

**Claude Desktop** (`claude_desktop_config.json`) — Desktop's built-in
connector UI ("Settings → Connectors → Add custom connector") will prompt
for the URL and let you add the header; the underlying config looks the
same as above, under `mcpServers`.

For local development, use `http://localhost:3000/api/mcp`.

## Authentication

Same token, same rules as the [REST API](api.md): `Authorization: Bearer
clsm_...`. A token grants the same access its owner has — it can read public
channels and anything it owns, and write only what it owns. "Owns" includes the
groups you belong to, up to the role you hold in each. An invalid or missing
token gets a `401` before any tool runs, as does one belonging to a banned
account.

## Tools

One tool per REST endpoint, plus `move_block`, which has no REST equivalent.
Reads are visible if a channel is public or you own it; writes require
ownership. A group's channels count as yours on both counts.

| Tool                | Equivalent                               | Notes                                                                                           |
| ------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `whoami`            | `GET /api/v1/me`                         | Your `handle`, and the block allowance `create_block` refuses on.                               |
| `list_channels`     | `GET /api/v1/channels`                   | Yours and your groups', each with the `handle` it lives under.                                  |
| `list_groups`       | `GET /api/v1/groups`                     | The groups you're in, with your `role` in each.                                                 |
| `leave_channel`     | `DELETE /api/v1/channels/:id/members/me` | `channelId`. Not one you manage.                                                                |
| `create_share_link` | `POST /api/v1/channels/:id/share-links`  | `channelId`, optional `blockId`, `label`, `expiresInDays` (null: never). Private channels only. |
| `list_share_links`  | `GET /api/v1/channels/:id/share-links`   | `channelId`. Ids, labels and expiry; not the URLs.                                              |
| `revoke_share_link` | `DELETE /api/v1/share-links/:id`         | `id`.                                                                                           |
| `create_channel`    | `POST /api/v1/channels`                  | `title`, optional `description`, `private`, `owner`.                                            |
| `get_channel`       | `GET /api/v1/channels/:id`               | `id`.                                                                                           |
| `update_channel`    | `PATCH /api/v1/channels/:id`             | `id` + any of `title`/`description`/`private`.                                                  |
| `delete_channel`    | `DELETE /api/v1/channels/:id`            | `id`. Cascades to the channel's blocks.                                                         |
| `list_blocks`       | `GET /api/v1/channels/:id/blocks`        | `channelId`, optional `limit`.                                                                  |
| `create_block`      | `POST /api/v1/channels/:id/blocks`       | `channelId`, `type` + the matching field, optional `tags`, `detect`, `title` (html).            |
| `get_block`         | `GET /api/v1/blocks/:id`                 | `id`.                                                                                           |
| `update_block`      | `PATCH /api/v1/blocks/:id`               | `id` + editable fields for that block's type, and `tags`.                                       |
| `delete_block`      | `DELETE /api/v1/blocks/:id`              | `id`.                                                                                           |
| `move_block`        | —                                        | `id`, `channelId`. You must own both channels.                                                  |

`create_block`/`update_block` field rules match the REST API: exactly one of
`text`/`url`/`image` for creation (matching `type`), and only that type's
field (plus `title`/`description`) on update. A url or html block's preview
screenshot captures in the background, exactly as it does over REST: the tool
returns immediately with `preview: null`, and `get_block` reports the same three
states the REST API documents — `null` while capturing, `{ "failed": true }`
after a permanent failure, `{ "image_url", "title" }` once it lands. An html
block is recaptured each time `update_block` replaces its source, and reads
`null` again until the new picture lands.

`list_blocks` and `search` leave an html block's source out of `text`, since
one block's source can run to 1 MB. `get_block` returns it.

Channels and blocks come back with the same page links the REST API documents
under "Page links" in [api.md](api.md): `page_url` on every channel and block,
and `full_page_url` on an html block (null on the rest). The block tool
descriptions tell agents to link with these rather than build the route, which
needs the channel owner's handle, not the block creator's.

`create_block` with `type: "html"` takes the page source in `html` and an
optional `title`, which defaults to the document's `<title>`; `update_block`
replaces an html block's source with `html`. The rules are the REST API's (see
"HTML blocks" in [api.md](api.md)): 1 MB of source, a CDN allowlist for
scripts, styles, fonts and `fetch()`, and Tailwind v4 classes compiled on
save. Both tool descriptions spell this out, naming
the instance's own allowlist, so an agent writes a page that renders.

`create_block` also takes `pdf` and `video`, each a URL the server fetches.
There is no way to hand bytes to a tool: a tool call is JSON, and base64
inflates by a third, which on a 100MB video is the whole context window. A REST
client with a local file posts `multipart/form-data` to
`POST /api/v1/channels/:id/blocks` instead.

A url passed to `create_block` is ingested as what it points at — tweet,
YouTube video or channel, Spotify item, GitHub repo or account, Instagram post,
direct image — each becoming that kind of block with its details fetched and
stored, exactly as a link pasted into the web app does. Anything else stays a
plain link with a screenshot, and a failed lookup falls back to one too. The
returned block's `type` is therefore often not `url`; `detect: false` forces a
plain link.

`tags` are accepted on both and replace the whole list, so pass the ones you
want to keep — `[]` on `update_block` clears them. They are alphanumeric with
dashes: spaces become dashes, anything else is dropped, and duplicates are
removed. The board filters on an exact match, so a tag written in any other
shape would match nothing, which is why the rule is shared with the editor
(`lib/tags.ts`) rather than restated here.

`move_block` only rewrites the block's `channel_id`, so the block keeps its id,
`created_at`, tags, content, and any cached screenshot. `update_block` can't do
this (`channel_id` isn't editable), and create-then-delete drops the timestamp
and the screenshot.

`copy_block` is the other half of that pair: it leaves the original in place and
makes a new block, with its own id and its own media reference, so the two can
be deleted independently. It also asks less — read on the source rather than
ownership — so a block from anyone's channel you can see may be copied into
yours.

There is no tool to mint an API token, and that is deliberate rather than an
oversight: a token able to mint tokens makes revocation unreliable, since
revoking the one you know about does nothing about the ones it already made.
Creating a token stays in the web app. Listing and revoking are here, because
they only ever take capability away.

`delete_group` takes a `confirm` flag the other tools don't. Deleting a group
deletes every channel it owns and every block in them, and nothing else in this
API cascades that far — the flag is there so a model has to mean it.

A failed call (bad input, not found, not yours) comes back as an MCP tool
error (`isError: true`) with a human-readable message — the agent sees it
and can retry or explain, rather than the server crashing.

## Design

The MCP route calls the same data-access layer (`lib/colosseum/*`) and
authorization helpers (`lib/colosseum/api-auth.ts`) as the REST API, so
there's one source of truth for "what can this token do" — no separate
auth path to keep in sync. It uses [`mcp-handler`](https://github.com/vercel/mcp-handler)
to bridge the MCP SDK's Streamable HTTP transport into a Next.js route
handler.

This intentionally differs from an earlier stdio-based design (spawn a local
script per client, talking to the REST API over HTTP): folding MCP into the
app itself means self-hosters don't run or deploy anything beyond the app
they already have, and any client can connect over the network instead of
needing a local checkout of this repo.
