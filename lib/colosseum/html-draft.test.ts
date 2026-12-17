import { beforeAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { GET as draftGET, POST as draftPOST } from "@/app/api/html/draft/route";
import { GET as htmlGET } from "@/app/api/html/[id]/route";
import { HTML_BLOCK_MAX_BYTES } from "@/lib/html-block";
import { seed, USERS } from "@/scripts/seed";
import { type Channel, createChannel } from "./channel";
import { type Column, uploadTextColumn } from "./column";
import {
  HTML_BLOCK_URL_TTL_SECONDS,
  createHtmlBlock,
  htmlBlockCsp,
  htmlDraftRequestAllowed,
  signHtmlBlock,
  signHtmlDraft,
  updateHtmlBlock,
  verifyHtmlDraftToken,
} from "./html-block";

process.env.AUTH_SECRET ??= "html-draft-test-secret";

const APP = "http://localhost:3000";
const SOURCE = `<!doctype html>
<html><head><title>Draft</title></head>
<body class="p-4 bg-indigo-600"><h1 class="text-2xl">Draft</h1></body></html>`;

let alicePrivate: Channel;
let block: Column;
let textBlock: Column;

beforeAll(async () => {
  delete process.env.BETTER_AUTH_URL;
  delete process.env.HTML_BLOCK_ORIGIN;
  await seed();
  alicePrivate = await createChannel({
    title: "HTML draft private",
    access: "private",
    owned_by: USERS.alice.ownerId,
  });
  ({ block } = await createHtmlBlock({
    userId: USERS.alice.id,
    channelId: alicePrivate.id,
    html: "<p>saved</p>",
  }));
  textBlock = await uploadTextColumn({
    created_by: USERS.alice.id,
    channel_id: alicePrivate.id,
    text: "plain",
  });
});

function post(
  fields: Record<string, string | undefined>,
  headers: Record<string, string> = { origin: APP, "sec-fetch-dest": "iframe" },
): Promise<Response> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) form.set(k, v);
  return draftPOST(
    new NextRequest(`${APP}/api/html/draft`, { method: "POST", body: form, headers }),
  );
}

async function expectRefused(res: Response, status = 404) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-security-policy")).toBe(htmlBlockCsp());
  expect(res.headers.get("content-type")).toStartWith("text/plain");
}

// --- tokens ---------------------------------------------------------------

test("a draft token names its user and block, and nothing else verifies", () => {
  const now = Date.now();
  const edit = signHtmlDraft({ userId: USERS.alice.id, blockId: 42 }, now);
  expect(verifyHtmlDraftToken(edit, now)).toEqual({ userId: USERS.alice.id, blockId: 42 });
  const fresh = signHtmlDraft({ userId: USERS.bob.id, blockId: null }, now);
  expect(verifyHtmlDraftToken(fresh, now)).toEqual({ userId: USERS.bob.id, blockId: null });

  // Expired.
  expect(verifyHtmlDraftToken(edit, now + HTML_BLOCK_URL_TTL_SECONDS * 1000 + 1000)).toBeNull();
  // Another block, or another user, under the same MAC.
  const [exp, , user, mac] = edit.split(".");
  expect(verifyHtmlDraftToken(`${exp}.43.${user}.${mac}`, now)).toBeNull();
  const bob = Buffer.from(USERS.bob.id).toString("base64url");
  expect(verifyHtmlDraftToken(`${exp}.42.${bob}.${mac}`, now)).toBeNull();
  // Junk, and a block's own serving token.
  expect(verifyHtmlDraftToken("", now)).toBeNull();
  expect(verifyHtmlDraftToken(null, now)).toBeNull();
  expect(verifyHtmlDraftToken(signHtmlBlock(42, now), now)).toBeNull();
});

test("only a frame the app itself posts into may load a draft", () => {
  const h = (init: Record<string, string>) => new Headers(init);
  expect(htmlDraftRequestAllowed(h({ origin: APP, "sec-fetch-dest": "iframe" }))).toBe(true);
  // A browser without fetch metadata, posting from the app.
  expect(htmlDraftRequestAllowed(h({ origin: APP }))).toBe(true);
  expect(htmlDraftRequestAllowed(h({}))).toBe(false);
  // A block's opaque origin.
  expect(htmlDraftRequestAllowed(h({ origin: "null", "sec-fetch-site": "cross-site" }))).toBe(
    false,
  );
  // Another site's form.
  expect(
    htmlDraftRequestAllowed(h({ origin: "https://evil.example", "sec-fetch-site": "cross-site" })),
  ).toBe(false);
  // The app's form, but opened as a page rather than in a frame.
  expect(htmlDraftRequestAllowed(h({ origin: APP, "sec-fetch-dest": "document" }))).toBe(false);
});

// --- the endpoint -----------------------------------------------------------

test("a draft renders exactly what saving it would serve", async () => {
  const t = signHtmlDraft({ userId: USERS.alice.id, blockId: block.id });
  const res = await post({ t, html: SOURCE });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-security-policy")).toBe(htmlBlockCsp());
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  const draft = await res.text();
  expect(draft).toContain("<style data-tailwind>");
  expect(draft).toContain('<h1 class="text-2xl">Draft</h1>');

  await updateHtmlBlock({ userId: USERS.alice.id, blockId: block.id, html: SOURCE });
  const served = await htmlGET(
    new NextRequest(`${APP}/api/html/${block.id}?t=${signHtmlBlock(block.id)}`),
    { params: Promise.resolve({ id: String(block.id) }) },
  );
  expect(served.status).toBe(200);
  expect(await served.text()).toBe(draft);
  for (const header of ["content-security-policy", "content-type", "x-content-type-options"]) {
    expect(served.headers.get(header)).toBe(res.headers.get(header));
  }
});

test("a fragment draft gets the same shell a saved fragment does", async () => {
  const t = signHtmlDraft({ userId: USERS.alice.id, blockId: null });
  const res = await post({ t, html: '<div class="grid grid-cols-3">x</div>' });
  expect(res.status).toBe(200);
  const body = await res.text();
  expect(body).toStartWith("<!doctype html>");
  expect(body).toContain("<style data-tailwind>");
});

test("a new block's draft needs only a signed-in user's token", async () => {
  const t = signHtmlDraft({ userId: USERS.bob.id, blockId: null });
  expect((await post({ t, html: "<p>new</p>" })).status).toBe(200);
});

test("editing a draft needs edit rights on the block, checked when it's served", async () => {
  // Bob can't read alice's private channel, so a token naming him is refused
  // even though its signature is good.
  await expectRefused(
    await post({ t: signHtmlDraft({ userId: USERS.bob.id, blockId: block.id }), html: "<p>x</p>" }),
  );
  // Not an html block.
  await expectRefused(
    await post({
      t: signHtmlDraft({ userId: USERS.alice.id, blockId: textBlock.id }),
      html: "<p>x</p>",
    }),
  );
  // Missing.
  await expectRefused(
    await post({ t: signHtmlDraft({ userId: USERS.alice.id, blockId: 999999999 }), html: "x" }),
  );
});

test("a request without a valid token, or from anywhere but the app, gets the sandboxed 404", async () => {
  const t = signHtmlDraft({ userId: USERS.alice.id, blockId: block.id });
  await expectRefused(await post({ html: SOURCE }));
  await expectRefused(await post({ t: "garbage", html: SOURCE }));
  await expectRefused(await post({ t }));
  await expectRefused(await post({ t, html: SOURCE }, {}));
  await expectRefused(
    await post(
      { t, html: SOURCE },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    ),
  );
  await expectRefused(await post({ t, html: SOURCE }, { origin: "null" }));
  await expectRefused(
    await post({ t, html: SOURCE }, { origin: APP, "sec-fetch-dest": "document" }),
  );
  // A draft has no address to open.
  await expectRefused(draftGET());
});

test("a draft over the size cap is refused, still under the CSP", async () => {
  const t = signHtmlDraft({ userId: USERS.alice.id, blockId: block.id });
  // Under the request cap in characters, over the source cap in UTF-8 bytes.
  const html = "€".repeat(Math.ceil(HTML_BLOCK_MAX_BYTES / 3) + 10);
  await expectRefused(await post({ t, html }), 413);
  await expectRefused(await post({ t, html: "x".repeat(HTML_BLOCK_MAX_BYTES * 3) }), 413);
});
