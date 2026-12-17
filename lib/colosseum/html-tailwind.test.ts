import { beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";

import { GET as htmlGET } from "@/app/api/html/[id]/route";
import { db } from "@/lib/db";
import { htmlBlockCss } from "@/lib/db/schema";
import migration from "@/scripts/data/0005-compile-html-block-tailwind";
import { seed, USERS } from "@/scripts/seed";
import { createChannel } from "./channel";
import { updateColumnText, uploadHtmlColumn } from "./column";
import { htmlBlockCsp } from "./html-block";
import {
  compileHtmlBlockCss,
  compileHtmlTailwind,
  extractCandidates,
  htmlTailwindHash,
  injectTailwindCss,
} from "./html-tailwind";

const PREFLIGHT_MARKER = "box-sizing: border-box";

const TAILWIND_PAGE = `<!doctype html><html><head><title>t</title></head>
<body><div class="bg-sky-500 p-4 md:flex hover:bg-sky-600 size-12 bg-[url('/a.png')]">Hi</div></body></html>`;

const HAND_WRITTEN_PAGE = `<!doctype html><html><head><style>
.container { max-width: 40rem; margin: 0 auto } h1 { margin: 2rem 0 }
</style></head><body><div class="container hidden"><h1 class="title">Notes</h1></div></body></html>`;

beforeAll(async () => {
  await seed();
});

function request(id: number): Promise<Response> {
  return htmlGET(new NextRequest(`http://localhost/api/html/${id}`), {
    params: Promise.resolve({ id: String(id) }),
  });
}

async function publicHtmlBlock(html: string) {
  const ch = await createChannel({
    title: "Tailwind",
    access: "public",
    owned_by: USERS.alice.ownerId,
  });
  return uploadHtmlColumn({ created_by: USERS.alice.id, channel_id: ch.id, html });
}

async function storedRow(id: number) {
  const [row] = await db.select().from(htmlBlockCss).where(eq(htmlBlockCss.column_id, id));
  return row;
}

// --- compile -------------------------------------------------------------

test("v4 utilities compile, with preflight", async () => {
  const { css, error } = await compileHtmlTailwind(TAILWIND_PAGE);
  expect(error).toBeNull();
  // v4 output: colors are oklch theme variables, and size-* is v4-only.
  expect(css).toContain("--color-sky-500: oklch(");
  expect(css).toContain(".bg-sky-500");
  expect(css).toContain(".size-12");
  expect(css).toContain("@media (width >= 48rem)");
  expect(css).toContain(".hover\\:bg-sky-600:hover");
  // Quotes inside brackets survive, because class attributes are read whole.
  expect(css).toContain("url('/a.png')");
  expect(css).toContain(PREFLIGHT_MARKER);
});

test("hand-written CSS gets no preflight, even with bare-word utility class names", async () => {
  const { css, error } = await compileHtmlTailwind(HAND_WRITTEN_PAGE);
  expect(error).toBeNull();
  expect(css ?? "").not.toContain(PREFLIGHT_MARKER);
});

test("a source with no utilities at all compiles to nothing", async () => {
  expect(await compileHtmlTailwind("<p>plain words only</p>")).toEqual({ css: null, error: null });
});

test("classes added from scripts are picked up", async () => {
  const src = `<div class="px-2" id="a"></div><script>a.classList.add('text-rose-700')</script>`;
  const { all } = extractCandidates(src);
  expect(all).toContain("text-rose-700");
  expect((await compileHtmlTailwind(src)).css).toContain(".text-rose-700");
});

// --- inlining ------------------------------------------------------------

test("the CSS goes first in <head>, and can't close its own <style> early", () => {
  const doc = injectTailwindCss("<!doctype html><html><head><title>x</title></head></html>", "a{}");
  expect(doc).toBe(
    "<!doctype html><html><head><style data-tailwind>a{}</style><title>x</title></head></html>",
  );
  expect(injectTailwindCss("<html><body></body></html>", "a{}")).toBe(
    "<html><style data-tailwind>a{}</style><body></body></html>",
  );
  expect(injectTailwindCss("<head><header></header>", "a{}")).toStartWith(
    "<head><style data-tailwind>",
  );
  expect(injectTailwindCss("<head>", "x{content:'</STYLE>'}")).toBe(
    "<head><style data-tailwind>x{content:'<\\/STYLE>'}</style>",
  );
  expect(injectTailwindCss("<p>x</p>", null)).toBe("<p>x</p>");
});

// --- storage and serving -------------------------------------------------

test("a saved block is served with its compiled CSS inline, still sandboxed", async () => {
  const block = await publicHtmlBlock(TAILWIND_PAGE);
  expect(await compileHtmlBlockCss(block.id, TAILWIND_PAGE)).toBeNull();
  const row = await storedRow(block.id);
  expect(row.source_hash).toBe(htmlTailwindHash(TAILWIND_PAGE));
  expect(row.css).toContain(".bg-sky-500");

  const res = await request(block.id);
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Security-Policy")).toBe(htmlBlockCsp());
  const body = await res.text();
  expect(body).toStartWith("<!doctype html><html><head><style data-tailwind>");
  expect(body).toContain(".bg-sky-500");
  expect(body).toContain('<div class="bg-sky-500 p-4');
  expect(body).not.toContain("cdn.tailwindcss.com");
});

test("a fragment gets the CSS in the shell's <head>", async () => {
  const block = await publicHtmlBlock('<p class="text-lg font-bold">hi</p>');
  const body = await (await request(block.id)).text();
  expect(body).toMatch(/<head><style data-tailwind>[^]*\.font-bold[^]*<\/style><meta charset/);
});

test("a hand-written page is served without preflight", async () => {
  const block = await publicHtmlBlock(HAND_WRITTEN_PAGE);
  const body = await (await request(block.id)).text();
  expect(body).not.toContain(PREFLIGHT_MARKER);
  expect(body).toContain(".container { max-width: 40rem");
});

test("an edit that skipped the compile is rebuilt on the next view", async () => {
  const block = await publicHtmlBlock('<p class="text-red-500">a</p>');
  await compileHtmlBlockCss(block.id, '<p class="text-red-500">a</p>');

  const edited = '<p class="text-emerald-500">b</p>';
  await updateColumnText(block.id, edited);
  const body = await (await request(block.id)).text();
  expect(body).toContain(".text-emerald-500");
  expect(body).not.toContain(".text-red-500");
  expect((await storedRow(block.id)).source_hash).toBe(htmlTailwindHash(edited));
});

test("the row goes when the block does", async () => {
  const block = await publicHtmlBlock('<p class="p-2">x</p>');
  await compileHtmlBlockCss(block.id, '<p class="p-2">x</p>');
  await db.execute(`delete from "column" where id = ${block.id}`);
  expect(await storedRow(block.id)).toBeUndefined();
});

test("the data migration compiles blocks that have no row, and only those", async () => {
  const uncompiled = await publicHtmlBlock('<p class="m-3">x</p>');
  const compiled = await publicHtmlBlock('<p class="m-4">x</p>');
  await compileHtmlBlockCss(compiled.id, '<p class="m-4">x</p>');
  const before = (await storedRow(compiled.id)).compiled_at;

  await migration.run();

  expect((await storedRow(uncompiled.id)).css).toContain(".m-3");
  expect((await storedRow(compiled.id)).compiled_at).toEqual(before);
});
