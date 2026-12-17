import { beforeAll, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { GET as htmlGET } from "@/app/api/html/[id]/route";
import { HTML_BLOCK_MAX_BYTES, HTML_BLOCK_SANDBOX } from "@/lib/html-block";
import { seed, USERS } from "@/scripts/seed";
import { createChannel } from "./channel";
import {
  HtmlBlockTooLargeError,
  getColumn,
  updateColumn,
  updateColumnText,
  uploadHtmlColumn,
  uploadTextColumn,
} from "./column";
import { buildChannelExport, toCSV, toJSON } from "./export";
import {
  DEFAULT_HTML_BLOCK_ALLOWED_ORIGINS,
  HTML_BLOCK_URL_TTL_SECONDS,
  htmlBlockAllowedOrigins,
  htmlBlockCsp,
  htmlBlockDocument,
  htmlBlockOrigin,
  htmlBlockSrc,
  signHtmlBlock,
  verifyHtmlBlockToken,
} from "./html-block";

process.env.AUTH_SECRET ??= "html-block-test-secret";

const ISSUE_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; " +
  "default-src 'none'; " +
  "script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com; " +
  "style-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com; " +
  "font-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com; " +
  "img-src https: data: blob:; " +
  "media-src https: data: blob:; " +
  "connect-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com";

const PAGE =
  "<!doctype html><html><body><h1>Hi</h1><script>document.title='x'</script></body></html>";

beforeAll(async () => {
  await seed();
});

function request(id: number | string, token?: string | null): Promise<Response> {
  const url = `http://localhost/api/html/${id}${token ? `?t=${encodeURIComponent(token)}` : ""}`;
  return htmlGET(new NextRequest(url), { params: Promise.resolve({ id: String(id) }) });
}

async function htmlBlockIn(access: "public" | "open" | "private", html = PAGE) {
  const ch = await createChannel({
    title: `HTML ${access}`,
    access,
    owned_by: USERS.alice.ownerId,
  });
  const block = await uploadHtmlColumn({
    created_by: USERS.alice.id,
    channel_id: ch.id,
    html,
    title: "Page",
  });
  return { ch, block };
}

function expectSandboxed(res: Response) {
  expect(res.headers.get("Content-Security-Policy")).toBe(htmlBlockCsp());
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
}

// --- policy ---------------------------------------------------------------

test("the default CSP is exactly the one the issue specifies", () => {
  expect(htmlBlockCsp(htmlBlockAllowedOrigins(undefined))).toBe(ISSUE_CSP);
  expect(htmlBlockCsp(htmlBlockAllowedOrigins(""))).toBe(ISSUE_CSP);
});

test("the CSP sandbox and the iframe attribute share one flag list, without allow-same-origin", () => {
  expect(htmlBlockCsp()).toStartWith(`sandbox ${HTML_BLOCK_SANDBOX.join(" ")};`);
  expect(HTML_BLOCK_SANDBOX as readonly string[]).not.toContain("allow-same-origin");
  expect(HTML_BLOCK_SANDBOX as readonly string[]).not.toContain("allow-top-navigation");
  expect(htmlBlockCsp()).not.toContain("allow-same-origin");
});

test("HTML_BLOCK_ALLOWED_ORIGINS replaces the defaults, and `none` empties them", () => {
  expect(htmlBlockAllowedOrigins("https://esm.sh, https://*.example.com:8443")).toEqual([
    "https://esm.sh",
    "https://*.example.com:8443",
  ]);
  expect(htmlBlockAllowedOrigins("none")).toEqual([]);
  expect(htmlBlockCsp([])).toBe(
    "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals; " +
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src 'none'; " +
      "img-src https: data: blob:; media-src https: data: blob:; connect-src 'none'",
  );
  expect(DEFAULT_HTML_BLOCK_ALLOWED_ORIGINS).toHaveLength(5);
});

test("an allowlist entry can't widen the policy or add a directive", () => {
  expect(
    htmlBlockAllowedOrigins(
      "* 'unsafe-eval' https://ok.dev;sandbox allow-same-origin https://a.com/path data: self http://x.test",
    ),
  ).toEqual(["http://x.test"]);
  // Whatever the env holds, the CSP keeps one sandbox directive and its flags.
  const csp = htmlBlockCsp(htmlBlockAllowedOrigins("https://a.com;sandbox allow-same-origin"));
  expect(csp.match(/(^|; )sandbox /g)).toHaveLength(1);
  expect(csp).not.toContain("allow-same-origin");
});

test("a fragment is wrapped in a document; a full document is served as written", () => {
  expect(htmlBlockDocument(PAGE)).toBe(PAGE);
  expect(htmlBlockDocument("  <HTML lang=en></HTML>")).toBe("  <HTML lang=en></HTML>");
  const wrapped = htmlBlockDocument("<p>hi</p>");
  expect(wrapped).toStartWith("<!doctype html>");
  expect(wrapped).toContain('<meta charset="utf-8">');
  expect(wrapped).toContain("<p>hi</p>");
});

// --- signed URLs ----------------------------------------------------------

test("a signature is valid for its block until it expires, and for nothing else", () => {
  const now = Date.now();
  const token = signHtmlBlock(42, now);
  expect(verifyHtmlBlockToken(42, token, now)).toBe(true);
  expect(verifyHtmlBlockToken(43, token, now)).toBe(false);
  expect(verifyHtmlBlockToken(42, token, now + HTML_BLOCK_URL_TTL_SECONDS * 1000 + 1)).toBe(false);

  const [expires, sig] = token.split(".");
  // Pushing the expiry out breaks the MAC.
  expect(verifyHtmlBlockToken(42, `${Number(expires) + 3600}.${sig}`, now)).toBe(false);
  const flipped = sig[0] === "A" ? `B${sig.slice(1)}` : `A${sig.slice(1)}`;
  expect(verifyHtmlBlockToken(42, `${expires}.${flipped}`, now)).toBe(false);
  for (const bad of [null, undefined, "", "abc", `${expires}.`, `.${sig}`, `${expires}.${sig}x`]) {
    expect(verifyHtmlBlockToken(42, bad, now)).toBe(false);
  }
});

test("signed URLs point at HTML_BLOCK_ORIGIN when it's set", () => {
  expect(htmlBlockOrigin(undefined)).toBe("");
  expect(htmlBlockOrigin("https://blocks.example.com/ignored/path")).toBe(
    "https://blocks.example.com",
  );
  expect(htmlBlockOrigin("javascript:alert(1)")).toBe("");
  expect(htmlBlockOrigin("not a url")).toBe("");

  const before = process.env.HTML_BLOCK_ORIGIN;
  try {
    process.env.HTML_BLOCK_ORIGIN = "https://blocks.example.com";
    expect(htmlBlockSrc(7)).toMatch(
      /^https:\/\/blocks\.example\.com\/api\/html\/7\?t=\d+\.[\w-]+$/,
    );
    delete process.env.HTML_BLOCK_ORIGIN;
    expect(htmlBlockSrc(7)).toMatch(/^\/api\/html\/7\?t=\d+\.[\w-]+$/);
  } finally {
    if (before === undefined) delete process.env.HTML_BLOCK_ORIGIN;
    else process.env.HTML_BLOCK_ORIGIN = before;
  }
});

// --- the route ------------------------------------------------------------

test("a public or open channel's block is served sandboxed without a signature", async () => {
  for (const access of ["public", "open"] as const) {
    const { block } = await htmlBlockIn(access);
    const res = await request(block.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Content-Security-Policy")).toBe(ISSUE_CSP);
    expectSandboxed(res);
    expect(await res.text()).toBe(PAGE);
  }
});

test("a private block needs a valid, unexpired signature for that block", async () => {
  const { block } = await htmlBlockIn("private");
  const other = await htmlBlockIn("private");

  for (const res of [
    await request(block.id),
    await request(block.id, "garbage"),
    await request(
      block.id,
      signHtmlBlock(block.id, Date.now() - 2 * HTML_BLOCK_URL_TTL_SECONDS * 1000),
    ),
    await request(block.id, signHtmlBlock(other.block.id)),
  ]) {
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expectSandboxed(res);
    expect(await res.text()).not.toContain("<h1>");
  }

  const ok = await request(block.id, signHtmlBlock(block.id));
  expect(ok.status).toBe(200);
  expectSandboxed(ok);
  expect(await ok.text()).toBe(PAGE);
});

test("non-html blocks, missing blocks and malformed ids are sandboxed 404s", async () => {
  const ch = await createChannel({
    title: "Plain",
    access: "public",
    owned_by: USERS.alice.ownerId,
  });
  const text = await uploadTextColumn({
    created_by: USERS.alice.id,
    channel_id: ch.id,
    text: "<script>alert(1)</script>",
  });
  for (const res of [
    await request(text.id),
    await request(text.id, signHtmlBlock(text.id)),
    await request(99999999),
    await request("abc"),
    await request("1e3"),
    await request("12345678901234567890"),
  ]) {
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expectSandboxed(res);
  }
});

// --- the 1 MB cap -----------------------------------------------------------

test("the 1 MB cap holds on create and on every text write, counted in bytes", async () => {
  const ch = await createChannel({ title: "Big", access: "public", owned_by: USERS.alice.ownerId });
  const atCap = "a".repeat(HTML_BLOCK_MAX_BYTES);
  const overCap = `${atCap}a`;
  // 3 bytes each in UTF-8: under the cap in characters, over it in bytes.
  const wide = "€".repeat(Math.floor(HTML_BLOCK_MAX_BYTES / 3) + 1);

  const block = await uploadHtmlColumn({
    created_by: USERS.alice.id,
    channel_id: ch.id,
    html: atCap,
  });
  for (const html of [overCap, wide]) {
    await expect(
      uploadHtmlColumn({ created_by: USERS.alice.id, channel_id: ch.id, html }),
    ).rejects.toBeInstanceOf(HtmlBlockTooLargeError);
    await expect(updateColumnText(block.id, html)).rejects.toBeInstanceOf(HtmlBlockTooLargeError);
    await expect(updateColumn(block.id, { text: html })).rejects.toBeInstanceOf(
      HtmlBlockTooLargeError,
    );
  }
  expect((await getColumn(block.id, { html: false }))?.text).toBe(atCap);

  // The cap is an HTML block rule; a text block's markdown isn't held to it.
  const textBlock = await uploadTextColumn({
    created_by: USERS.alice.id,
    channel_id: ch.id,
    text: "x",
  });
  expect((await updateColumnText(textBlock.id, overCap))?.text).toBe(overCap);
});

// --- export -----------------------------------------------------------------

// Enough of RFC 4180 to read back what toCSV writes.
function parseCSV(input: string): string[][] {
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      rows[rows.length - 1].push(cell);
      cell = "";
    } else if (c === "\r" && input[i + 1] === "\n") {
      rows[rows.length - 1].push(cell);
      cell = "";
      rows.push([]);
      i++;
    } else cell += c;
  }
  rows[rows.length - 1].push(cell);
  return rows;
}

test("a channel export carries an HTML block's type and source unchanged", async () => {
  const source = '<!doctype html>\r\n<p class="a, b">"quoted"\n€</p><script>x = 1;</script>';
  const { ch, block } = await htmlBlockIn("public", source);
  const column = (await getColumn(block.id, { html: false }))!;
  const data = buildChannelExport(ch, [column], new Map());

  const json = JSON.parse(toJSON(data));
  expect(json.blocks[0].type).toBe("html");
  expect(json.blocks[0].text).toBe(source);
  expect(json.blocks[0].title).toBe("Page");

  const [header, row] = parseCSV(toCSV(data));
  expect(row[header.indexOf("type")]).toBe("html");
  expect(row[header.indexOf("text")]).toBe(source);
});
