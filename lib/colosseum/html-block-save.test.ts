import { afterAll, beforeAll, expect, test } from "bun:test";

import { POST as mcpPOST } from "@/app/api/[transport]/route";
import { GET as blockGET, PATCH as blockPATCH } from "@/app/api/v1/blocks/[id]/route";
import { GET as searchGET } from "@/app/api/v1/search/route";
import { GET as blocksGET, POST as blocksPOST } from "@/app/api/v1/channels/[id]/blocks/route";
import { HTML_BLOCK_MAX_BYTES, htmlFileTitle, isHtmlDocument, isHtmlFile } from "@/lib/html-block";
import { seed, USERS } from "@/scripts/seed";
import { getColumnQuota, setUserLimits } from "./admin";
import { createApiToken } from "./api-auth";
import { type Channel, createChannel } from "./channel";
import { getColumn, uploadTextColumn } from "./column";
import { db } from "@/lib/db";
import { htmlBlockCss } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { HtmlBlockSaveError, createHtmlBlock, htmlTitle, updateHtmlBlock } from "./html-block";

const PAGE = `<!doctype html>
<html><head><title>Tide &amp; Time</title></head>
<body class="p-4"><h1>Tides</h1><script>document.body.dataset.ok = "1"</script></body></html>`;

const TOO_BIG = "<p>" + "x".repeat(HTML_BLOCK_MAX_BYTES) + "</p>";

let alicePublic: Channel;
let alicePrivate: Channel;
let aliceOpen: Channel;
let aliceToken: string;
let bobToken: string;

beforeAll(async () => {
  await seed();
  const owned_by = USERS.alice.ownerId;
  alicePublic = await createChannel({ title: "HTML save public", access: "public", owned_by });
  alicePrivate = await createChannel({ title: "HTML save private", access: "private", owned_by });
  aliceOpen = await createChannel({ title: "HTML save open", access: "open", owned_by });
  aliceToken = (await createApiToken({ userId: USERS.alice.id, name: "html-save" })).token;
  bobToken = (await createApiToken({ userId: USERS.bob.id, name: "html-save" })).token;
});

afterAll(async () => {
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
});

async function refusal(p: Promise<unknown>): Promise<HtmlBlockSaveError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HtmlBlockSaveError) return e;
    throw e;
  }
  throw new Error("expected the save to be refused");
}

// --- detection ------------------------------------------------------------

test("a pasted document is recognised, a fragment or prose is not", () => {
  expect(isHtmlDocument("<!doctype html><p>hi</p>")).toBe(true);
  expect(isHtmlDocument("  \n<!DOCTYPE HTML>\n<html>")).toBe(true);
  expect(isHtmlDocument("<html lang=en>")).toBe(true);
  expect(isHtmlDocument("<html>")).toBe(true);
  expect(isHtmlDocument("﻿<!doctype html>")).toBe(true);
  expect(isHtmlDocument("<p>a fragment</p>")).toBe(false);
  expect(isHtmlDocument("<htmlish>")).toBe(false);
  expect(isHtmlDocument("my <html> notes")).toBe(false);
  expect(isHtmlDocument("<!doctype svg>")).toBe(false);
});

test(".html files are recognised by type or name", () => {
  expect(isHtmlFile({ name: "page.html", type: "" })).toBe(true);
  expect(isHtmlFile({ name: "PAGE.HTM", type: "" })).toBe(true);
  expect(isHtmlFile({ name: "upload", type: "text/html" })).toBe(true);
  expect(isHtmlFile({ name: "notes.md", type: "text/markdown" })).toBe(false);
  expect(htmlFileTitle("chart.html", "<p>no title</p>")).toBe("chart");
  expect(htmlFileTitle("chart.html", PAGE)).toBeUndefined();
});

test("the default title is the document's <title>, decoded and trimmed", () => {
  expect(htmlTitle(PAGE)).toBe("Tide & Time");
  expect(htmlTitle("<title>\n  A &lt;b&gt; &#x1F30A; &#8212; c\n</title>")).toBe("A <b> 🌊 — c");
  expect(htmlTitle("<title>   </title>")).toBeNull();
  expect(htmlTitle("<p>none</p>")).toBeNull();
  expect(htmlTitle(`<title>${"y".repeat(500)}</title>`)?.length).toBe(200);
});

// --- create ---------------------------------------------------------------

test("createHtmlBlock stores the source and takes the page's title", async () => {
  const { block } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePublic.id,
    html: PAGE,
  });
  expect(block.type).toBe("html");
  // A plain read leaves the source out; the source-returning read has it.
  expect(block.text).toBeUndefined();
  expect((await getColumn(block.id, { html: false }))?.text).toBe(PAGE);
  expect(block.title).toBe("Tide & Time");
  expect(block.created_by).toBe(USERS.alice.id);

  const { block: named } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePublic.id,
    html: PAGE,
    title: "  Mine  ",
  });
  expect(named.title).toBe("Mine");
  const { block: fragment } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePublic.id,
    html: "<p>bare</p>",
  });
  expect(fragment.title ?? null).toBeNull();
});

test("createHtmlBlock refuses empty and oversized sources", async () => {
  const base = { userId: USERS.alice.id, channelId: alicePublic.id };
  expect((await refusal(createHtmlBlock({ ...base, html: "  \n" }))).status).toBe(400);
  expect((await refusal(createHtmlBlock({ ...base, html: undefined as never }))).status).toBe(400);
  const big = await refusal(createHtmlBlock({ ...base, html: TOO_BIG }));
  expect(big.status).toBe(422);
  expect(big.message).toBe("HTML blocks can be at most 1 MB.");
  // Under the cap in characters, over it in UTF-8 bytes.
  const wide = "€".repeat(Math.ceil(HTML_BLOCK_MAX_BYTES / 3) + 1);
  expect((await refusal(createHtmlBlock({ ...base, html: wide }))).status).toBe(422);
});

test("createHtmlBlock applies the channel's contributor rule", async () => {
  // A public channel with no members is owner-only; a private one is hidden.
  const forbidden = await refusal(
    createHtmlBlock({ userId: USERS.bob.id, channelId: alicePublic.id, html: PAGE }),
  );
  expect(forbidden.status).toBe(403);
  const hidden = await refusal(
    createHtmlBlock({ userId: USERS.bob.id, channelId: alicePrivate.id, html: PAGE }),
  );
  expect(hidden.status).toBe(404);
  expect(hidden.message).toBe("Not found.");
  expect(
    (await refusal(createHtmlBlock({ userId: USERS.bob.id, channelId: 999_999_999, html: PAGE })))
      .status,
  ).toBe(404);
  // Anyone signed in may add to an open channel.
  const { block: open } = await createHtmlBlock({
    userId: USERS.bob.id,
    channelId: aliceOpen.id,
    html: PAGE,
  });
  expect(open.created_by).toBe(USERS.bob.id);
});

test("createHtmlBlock holds the block quota", async () => {
  const { used } = await getColumnQuota(USERS.bob.id);
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: used });
  try {
    const over = await refusal(
      createHtmlBlock({ userId: USERS.bob.id, channelId: aliceOpen.id, html: PAGE }),
    );
    expect(over.status).toBe(403);
    expect(over.message).toBe(`You've reached your limit of ${used} columns.`);
  } finally {
    await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
  }
});

// --- update ---------------------------------------------------------------

test("updateHtmlBlock replaces the source for the creator or channel owner only", async () => {
  const { block } = await createHtmlBlock({
    userId: USERS.bob.id,
    channelId: aliceOpen.id,
    html: PAGE,
  });
  const { block: byCreator } = await updateHtmlBlock({
    userId: USERS.bob.id,
    blockId: block.id,
    html: "<p>v2</p>",
  });
  expect((await getColumn(block.id, { html: false }))?.text).toBe("<p>v2</p>");
  // The title isn't touched by a source save.
  expect(byCreator.title).toBe("Tide & Time");
  const { block: byOwner } = await updateHtmlBlock({
    userId: USERS.alice.id,
    blockId: block.id,
    html: "<p>v3</p>",
  });
  expect(byOwner.id).toBe(block.id);
  expect((await getColumn(block.id, { html: false }))?.text).toBe("<p>v3</p>");

  const { block: alices } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: aliceOpen.id,
    html: PAGE,
  });
  expect(
    (await refusal(updateHtmlBlock({ userId: USERS.bob.id, blockId: alices.id, html: "<p/>" })))
      .status,
  ).toBe(403);
  const { block: secret } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePrivate.id,
    html: PAGE,
  });
  expect(
    (await refusal(updateHtmlBlock({ userId: USERS.bob.id, blockId: secret.id, html: "<p/>" })))
      .status,
  ).toBe(404);
  expect(
    (await refusal(updateHtmlBlock({ userId: USERS.alice.id, blockId: 999_999_999, html: "<p/>" })))
      .status,
  ).toBe(404);
  expect(
    (await refusal(updateHtmlBlock({ userId: USERS.alice.id, blockId: alices.id, html: TOO_BIG })))
      .status,
  ).toBe(422);
  expect((await getColumn(alices.id, { html: false }))?.text).toBe(PAGE);
});

test("updateHtmlBlock won't turn another block type's text into HTML", async () => {
  const text = await uploadTextColumn({
    created_by: USERS.alice.id,
    channel_id: alicePublic.id,
    text: "plain",
  });
  const refused = await refusal(
    updateHtmlBlock({ userId: USERS.alice.id, blockId: text.id, html: PAGE }),
  );
  expect(refused.status).toBe(400);
  expect((await getColumn(text.id, { html: false }))?.text).toBe("plain");
});

// --- Tailwind -------------------------------------------------------------

async function storedCss(columnId: number) {
  const [row] = await db.select().from(htmlBlockCss).where(eq(htmlBlockCss.column_id, columnId));
  return row ?? null;
}

test("every save compiles the block's Tailwind and reports the result", async () => {
  const created = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePublic.id,
    html: '<div class="bg-indigo-600 p-4">a</div>',
  });
  expect(created.tailwindError).toBeNull();
  expect((await storedCss(created.block.id))?.css).toContain("bg-indigo-600");

  const updated = await updateHtmlBlock({
    userId: USERS.alice.id,
    blockId: created.block.id,
    html: '<div class="text-emerald-500">b</div>',
  });
  expect(updated.tailwindError).toBeNull();
  const css = (await storedCss(created.block.id))?.css ?? "";
  expect(css).toContain("text-emerald-500");
  expect(css).not.toContain("bg-indigo-600");
});

// --- REST -----------------------------------------------------------------

function restCreate(token: string, channelId: number, body: unknown): Promise<Response> {
  const req = new Request(`http://localhost/api/v1/channels/${channelId}/blocks`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return blocksPOST(req, { params: Promise.resolve({ id: String(channelId) }) });
}

function restPatch(token: string, blockId: number, body: unknown): Promise<Response> {
  const req = new Request(`http://localhost/api/v1/blocks/${blockId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return blockPATCH(req, { params: Promise.resolve({ id: String(blockId) }) });
}

test("REST: create and replace an html block", async () => {
  const res = await restCreate(aliceToken, alicePublic.id, {
    type: "html",
    html: PAGE,
    tags: ["page"],
  });
  expect(res.status).toBe(201);
  const body = (await res.clone().json()) as { tailwind_error?: string | null };
  expect(body.tailwind_error).toBeNull();
  const { block } = (await res.json()) as {
    block: { id: number; type: string; text: string; title: string; tags: string[] };
  };
  expect(block.type).toBe("html");
  expect(block.text).toBe(PAGE);
  expect(block.title).toBe("Tide & Time");
  expect(block.tags).toEqual(["page"]);

  const patched = await restPatch(aliceToken, block.id, { html: "<p>new</p>", title: "Renamed" });
  expect(patched.status).toBe(200);
  const patchedBody = (await patched.json()) as {
    block: { text: string; title: string };
    tailwind_error?: string | null;
  };
  expect(patchedBody.tailwind_error).toBeNull();
  const after = patchedBody.block;
  expect(after.text).toBe("<p>new</p>");
  expect(after.title).toBe("Renamed");

  // `text` isn't a way around the save path for an html block.
  const viaText = await restPatch(aliceToken, block.id, { text: "<p>sneaky</p>" });
  expect(viaText.status).toBe(400);
  expect(((await viaText.json()) as { error: string }).error).toBe(
    "No editable fields provided. Allowed: title, description, html, tags.",
  );
  expect((await getColumn(block.id, { html: false }))?.text).toBe("<p>new</p>");
});

test("REST: html failures answer like other block types", async () => {
  const big = await restCreate(aliceToken, alicePublic.id, { type: "html", html: TOO_BIG });
  expect(big.status).toBe(422);
  expect(((await big.json()) as { error: string }).error).toBe("HTML blocks can be at most 1 MB.");

  const missing = await restCreate(aliceToken, alicePublic.id, { type: "html" });
  expect(missing.status).toBe(400);

  const forbidden = await restCreate(bobToken, alicePublic.id, { type: "html", html: PAGE });
  expect(forbidden.status).toBe(403);
  const hidden = await restCreate(bobToken, alicePrivate.id, { type: "html", html: PAGE });
  expect(hidden.status).toBe(404);

  const { used } = await getColumnQuota(USERS.bob.id);
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: used });
  try {
    const over = await restCreate(bobToken, aliceOpen.id, { type: "html", html: PAGE });
    expect(over.status).toBe(403);
  } finally {
    await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
  }

  const { block } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePublic.id,
    html: PAGE,
  });
  const tooBigPatch = await restPatch(aliceToken, block.id, { html: TOO_BIG, title: "kept?" });
  expect(tooBigPatch.status).toBe(422);
  // A refused source save leaves the rest of the block alone.
  expect((await getColumn(block.id, { html: false }))?.title).toBe("Tide & Time");
  expect((await restPatch(bobToken, block.id, { html: "<p/>" })).status).toBe(403);
});

// --- MCP ------------------------------------------------------------------

let rpcId = 0;
async function mcpCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; text: string }> {
  const req = new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const res = await mcpPOST(req);
  expect(res.status).toBe(200);
  const raw = await res.text();
  // The stateless transport may answer as one SSE event or as plain JSON.
  const payload = raw.startsWith("{") ? raw : /^data: (.*)$/m.exec(raw)![1];
  const result = (
    JSON.parse(payload) as {
      result: { isError?: boolean; content: { text: string }[] };
    }
  ).result;
  return { isError: result.isError, text: result.content[0].text };
}

async function mcpList(token: string): Promise<{ name: string; description: string }[]> {
  const req = new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/list", params: {} }),
  });
  const raw = await (await mcpPOST(req)).text();
  const payload = raw.startsWith("{") ? raw : /^data: (.*)$/m.exec(raw)![1];
  return (JSON.parse(payload) as { result: { tools: { name: string; description: string }[] } })
    .result.tools;
}

test("MCP: create_block and update_block take html", async () => {
  const tools = await mcpList(aliceToken);
  const create = tools.find((t) => t.name === "create_block")!;
  expect(create.description).toContain("Tailwind v4");
  expect(create.description).toContain("https://cdn.jsdelivr.net");
  expect(tools.find((t) => t.name === "update_block")!.description).toContain("Tailwind v4");

  const created = await mcpCall(aliceToken, "create_block", {
    channelId: alicePublic.id,
    type: "html",
    html: PAGE,
    tags: ["mcp"],
  });
  expect(created.isError).toBeFalsy();
  const block = (
    JSON.parse(created.text) as {
      block: { id: number; type: string; title: string; tags: string[] };
    }
  ).block;
  expect(block.type).toBe("html");
  expect(block.title).toBe("Tide & Time");
  expect(block.tags).toEqual(["mcp"]);
  expect((JSON.parse(created.text) as { tailwind_error: unknown }).tailwind_error).toBeNull();

  const updated = await mcpCall(aliceToken, "update_block", {
    id: block.id,
    html: "<p>mcp v2</p>",
  });
  expect(updated.isError).toBeFalsy();
  expect((JSON.parse(updated.text) as { tailwind_error: unknown }).tailwind_error).toBeNull();
  expect((await getColumn(block.id, { html: false }))?.text).toBe("<p>mcp v2</p>");

  const big = await mcpCall(aliceToken, "create_block", {
    channelId: alicePublic.id,
    type: "html",
    html: TOO_BIG,
  });
  expect(big.isError).toBe(true);
  expect(big.text).toBe("HTML blocks can be at most 1 MB.");

  const denied = await mcpCall(bobToken, "update_block", { id: block.id, html: "<p/>" });
  expect(denied.isError).toBe(true);

  const { used } = await getColumnQuota(USERS.bob.id);
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: used });
  try {
    const over = await mcpCall(bobToken, "create_block", {
      channelId: aliceOpen.id,
      type: "html",
      html: PAGE,
    });
    expect(over.isError).toBe(true);
    expect(over.text).toBe(`You've reached your limit of ${used} columns.`);
  } finally {
    await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
  }
});

test("lists and search leave html source out, get_block returns it", async () => {
  const ch = await createChannel({
    title: "HTML lists",
    access: "public",
    owned_by: USERS.alice.ownerId,
  });
  const source = "<!doctype html><title>Listless Quokka</title><p>big source</p>";
  const { block } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: ch.id,
    html: source,
  });
  type Listed = { id: number; type: string; title?: string; text?: string };
  const htmlIn = (blocks: Listed[]) => blocks.find((b) => b.id === block.id)!;

  const auth = { Authorization: `Bearer ${aliceToken}` };
  const restList = (await (
    await blocksGET(
      new Request(`http://localhost/api/v1/channels/${ch.id}/blocks`, { headers: auth }),
      {
        params: Promise.resolve({ id: String(ch.id) }),
      },
    )
  ).json()) as { blocks: Listed[] };
  expect(htmlIn(restList.blocks).title).toBe("Listless Quokka");
  expect("text" in htmlIn(restList.blocks)).toBe(false);

  const restSearch = (await (
    await searchGET(
      new Request("http://localhost/api/v1/search?q=Listless%20Quokka", { headers: auth }),
    )
  ).json()) as { blocks: Listed[] };
  expect("text" in htmlIn(restSearch.blocks)).toBe(false);

  const mcpListed = await mcpCall(aliceToken, "list_blocks", { channelId: ch.id });
  expect(mcpListed.isError).toBeFalsy();
  expect("text" in htmlIn((JSON.parse(mcpListed.text) as { blocks: Listed[] }).blocks)).toBe(false);

  const mcpSearch = await mcpCall(aliceToken, "search", { query: "Listless Quokka" });
  expect("text" in htmlIn((JSON.parse(mcpSearch.text) as { blocks: Listed[] }).blocks)).toBe(false);

  const got = await mcpCall(aliceToken, "get_block", { id: block.id });
  expect((JSON.parse(got.text) as { block: Listed }).block.text).toBe(source);
  const restGot = (await (
    await blockGET(new Request(`http://localhost/api/v1/blocks/${block.id}`, { headers: auth }), {
      params: Promise.resolve({ id: String(block.id) }),
    })
  ).json()) as { block: Listed };
  expect(restGot.block.text).toBe(source);
});

test("MCP: create_block and update_block tell agents to poll an html block's preview", async () => {
  const tools = await mcpList(aliceToken);
  expect(tools.find((t) => t.name === "create_block")!.description).toContain(
    "A url or html block's preview screenshot",
  );
  expect(tools.find((t) => t.name === "update_block")!.description).toContain(
    "recaptures its preview",
  );
  expect(tools.find((t) => t.name === "list_blocks")!.description).toContain(
    "get_block returns it",
  );
});

test("MCP: create_block holds the block quota for every type", async () => {
  const { used } = await getColumnQuota(USERS.bob.id);
  await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: used });
  try {
    const over = await mcpCall(bobToken, "create_block", {
      channelId: aliceOpen.id,
      type: "text",
      text: "one too many",
    });
    expect(over.isError).toBe(true);
    expect(over.text).toBe(`You've reached your limit of ${used} columns.`);
    expect((await getColumnQuota(USERS.bob.id)).used).toBe(used);
  } finally {
    await setUserLimits(USERS.bob.id, { invite_limit: null, column_limit: null });
  }
  const ok = await mcpCall(bobToken, "create_block", {
    channelId: aliceOpen.id,
    type: "text",
    text: "under the limit",
  });
  expect(ok.isError).toBeFalsy();
});
