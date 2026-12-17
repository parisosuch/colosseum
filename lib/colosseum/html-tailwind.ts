import "server-only";

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { compile } from "tailwindcss-v4";

import { db } from "@/lib/db";
import { htmlBlockCss } from "@/lib/db/schema";
import { logError } from "@/lib/log";

// Tailwind for HTML blocks. A block's source is compiled with Tailwind v4 (the
// version Claude writes for artifacts) when it is saved, and /api/html/<id>
// inlines the result, so a block never loads the Tailwind CDN script.
//
// The app itself is on Tailwind v3. v4 is installed under the `tailwindcss-v4`
// alias and only its `compile()` API is used, with the block's source as the
// only content, so tailwind.config.ts never comes into it.

// Found from the working directory, like lib/changelog.ts finds CHANGELOG.md.
// require.resolve won't do: webpack rewrites it into a module id in the dev
// server's bundle.
const PACKAGE_DIR = path.join(process.cwd(), "node_modules", "tailwindcss-v4");
const TAILWIND_VERSION: string = JSON.parse(
  readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8"),
).version;

// Bump when the extraction or the preflight rule below changes, so stored CSS
// built under the old rules is treated as stale and rebuilt on next view.
const RULES_REVISION = 1;

// What a stored row was compiled from. A row whose hash doesn't match the
// block's current source (an edit through a path that didn't recompile, a
// copied block, a Tailwind upgrade) is stale and gets rebuilt.
export function htmlTailwindHash(source: string): string {
  return createHash("sha256")
    .update(`${TAILWIND_VERSION}:${RULES_REVISION}\0${source}`)
    .digest("base64url");
}

const stylesheets = new Map<string, Promise<string>>();

function loadStylesheet(id: string, base: string) {
  // Only Tailwind's own stylesheets: the input below imports nothing else.
  const name = id.replace(/^tailwindcss\/?/, "") || "index.css";
  const file = path.join(PACKAGE_DIR, name.endsWith(".css") ? name : `${name}.css`);
  if (path.dirname(file) !== PACKAGE_DIR) {
    return Promise.reject(new Error(`unexpected stylesheet import ${JSON.stringify(id)}`));
  }
  let content = stylesheets.get(file);
  if (!content) {
    content = readFile(file, "utf8");
    stylesheets.set(file, content);
  }
  return content.then((text) => ({ path: file, base, content: text }));
}

// Theme and utilities, with no preflight.
const UTILITIES_INPUT = [
  "@layer theme, base, components, utilities;",
  '@import "tailwindcss/theme.css" layer(theme);',
  '@import "tailwindcss/utilities.css" layer(utilities);',
].join("\n");

// The same plus preflight, which is what `@import "tailwindcss"` is.
const FULL_INPUT = '@import "tailwindcss";';

function compiler(input: string) {
  return compile(input, { base: PACKAGE_DIR, loadStylesheet });
}

// A class attribute's value (or a JSX/JS className), which is where
// candidates with quotes or spaces inside brackets live, e.g.
// class="bg-[url('/a.png')]".
const CLASS_ATTR_RE = /\bclass(?:Name)?\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/gi;
// Everything else: classes built in scripts, template strings, and so on.
// Tailwind drops tokens that aren't utilities.
const TOKEN_SPLIT_RE = /[\s"'`<>=;{}\\]+/;
// Longer than any utility anyone writes; skips base64 blobs and minified runs.
const MAX_CANDIDATE_LENGTH = 200;

export function extractCandidates(source: string): { all: string[]; inClass: string[] } {
  const inClass = new Set<string>();
  for (const m of source.matchAll(CLASS_ATTR_RE)) {
    for (const token of (m[1] ?? m[2] ?? m[3] ?? "").split(/\s+/)) {
      if (token && token.length <= MAX_CANDIDATE_LENGTH) inClass.add(token);
    }
  }
  const all = new Set(inClass);
  for (const token of source.split(TOKEN_SPLIT_RE)) {
    if (token && token.length <= MAX_CANDIDATE_LENGTH) all.add(token);
  }
  return { all: [...all], inClass: [...inClass] };
}

// A class name that reads as Tailwind rather than a hand-written stylesheet's.
// Bare words like `container`, `hidden`, `flex` or `grid` are Tailwind
// utilities too, but they're also ordinary class names, and a page of
// hand-written CSS that uses one shouldn't get its defaults reset by preflight.
function looksLikeTailwind(candidate: string): boolean {
  return /[-:[/]/.test(candidate);
}

export type TailwindResult = {
  // Null when the source uses no Tailwind utilities, or the compile failed.
  css: string | null;
  error: string | null;
};

// Compiles the Tailwind CSS a block's source needs. Never throws: a failure
// comes back as `error`, and the block is served without Tailwind.
export async function compileHtmlTailwind(source: string): Promise<TailwindResult> {
  try {
    const { all, inClass } = extractCandidates(source);
    const distinctive = inClass.filter(looksLikeTailwind);

    // build() is incremental: each call adds to what the compiler has seen
    // and returns the CSS for all of it. So an empty build is the baseline,
    // and anything a later build adds came from the candidates given.
    const utilities = await compiler(UTILITIES_INPUT);
    const baseline = utilities.build([]);
    const usesTailwind = utilities.build(distinctive) !== baseline;
    if (!usesTailwind) {
      const css = utilities.build(all);
      return { css: css === baseline ? null : css, error: null };
    }
    const full = await compiler(FULL_INPUT);
    return { css: full.build(all), error: null };
  } catch (e) {
    return { css: null, error: e instanceof Error ? e.message : String(e) };
  }
}

// Compiles a block's Tailwind and stores it beside the block. Called by the
// HTML block save path after the source is written; returns the compile error,
// if any, for whoever saved the block. Never throws, so it can't fail a save.
export async function compileHtmlBlockCss(
  columnId: number,
  source: string,
): Promise<string | null> {
  const { css, error } = await compileHtmlTailwind(source);
  try {
    await storeCss(columnId, htmlTailwindHash(source), css, error);
  } catch (e) {
    logError("html-tailwind", `failed to store tailwind css for block ${columnId}`, e);
  }
  if (error) logError("html-tailwind", `tailwind compile failed for block ${columnId}`, error);
  return error;
}

async function storeCss(columnId: number, hash: string, css: string | null, error: string | null) {
  const values = { source_hash: hash, css, error, compiled_at: new Date() };
  await db
    .insert(htmlBlockCss)
    .values({ column_id: columnId, ...values })
    .onConflictDoUpdate({ target: htmlBlockCss.column_id, set: values });
}

// The CSS to inline when serving a block. The stored copy when it was built
// from this exact source, otherwise a fresh compile, stored for next time.
export async function htmlBlockTailwindCss(
  columnId: number,
  source: string,
): Promise<string | null> {
  const hash = htmlTailwindHash(source);
  const [row] = await db
    .select({ source_hash: htmlBlockCss.source_hash, css: htmlBlockCss.css })
    .from(htmlBlockCss)
    .where(eq(htmlBlockCss.column_id, columnId))
    .limit(1);
  if (row?.source_hash === hash) return row.css;

  const { css, error } = await compileHtmlTailwind(source);
  if (error) {
    // Not stored: the compile's input is fixed and unknown classes are
    // skipped, so a failure here is the environment, and the next view
    // should try again rather than serve a cached failure.
    logError("html-tailwind", `tailwind compile failed for block ${columnId}`, error);
    return null;
  }
  try {
    await storeCss(columnId, hash, css, null);
  } catch (e) {
    // Serving still works; the next view compiles again.
    logError("html-tailwind", `failed to store tailwind css for block ${columnId}`, e);
  }
  return css;
}

// Puts the compiled CSS into a full document (htmlBlockDocument's output) as
// the first thing in <head>. Tailwind's rules are all in cascade layers, so the
// block's own unlayered CSS still wins wherever both set something.
export function injectTailwindCss(document: string, css: string | null): string {
  if (!css) return document;
  // `</style` inside the CSS (an arbitrary value can hold one) would end the
  // element early. `<\/` reads the same to the CSS parser.
  const tag = `<style data-tailwind>${css.replace(/<\/(style)/gi, "<\\/$1")}</style>`;
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(document);
    if (m) {
      const at = m.index + m[0].length;
      return document.slice(0, at) + tag + document.slice(at);
    }
  }
  return tag + document;
}
