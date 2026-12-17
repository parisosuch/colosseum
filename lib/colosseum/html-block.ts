import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

import { HTML_BLOCK_SANDBOX, htmlSourceTooLarge } from "@/lib/html-block";
import { logInfo } from "@/lib/log";
import { assertColumnQuota } from "./admin";
import {
  canContributeChannel,
  canManageChannel,
  canReadChannel,
  getChannel,
  resolveChannelViewer,
  viewerScope,
} from "./channel";
import {
  type Column,
  HtmlBlockTooLargeError,
  getColumn,
  updateColumn,
  uploadHtmlColumn,
} from "./column";
import { compileHtmlBlockCss } from "./html-tailwind";
import { createRateLimiter, type RateLimitConfig } from "./rate-limit";

// These settings are read on every request; say what's wrong with one once per
// process rather than once per block view.
const warned = new Set<string>();
function warnOnce(message: string): void {
  if (warned.has(message)) return;
  warned.add(message);
  logInfo("html-block", message);
}

// Serving policy for HTML blocks: the Content-Security-Policy every response
// from /api/html/<id> carries, the network allowlist inside it, and the signed
// URLs that let an embedding page show a private block without cookies.
//
// Isolation comes from the CSP's `sandbox` directive, which has no
// `allow-same-origin`: the document gets an opaque origin even when someone
// opens the URL directly, so the block's scripts can't read the app's cookies
// or storage, call the app as the viewer, or touch the page that embeds it.

// What block scripts, styles, fonts and fetch() may reach when the hoster sets
// nothing: the CDNs Claude artifacts allow, plus Google Fonts' two hosts.
export const DEFAULT_HTML_BLOCK_ALLOWED_ORIGINS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
];

// A CSP host-source with an explicit scheme: https://host, https://*.host, an
// optional port. Anything else (keywords, paths, quotes, `*`, separators) is
// dropped, so a typo in .env can't widen the policy or add a directive.
const HOST_SOURCE_RE = /^https?:\/\/(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/i;

// The allowlist, read at request time so a hoster can change it in .env
// without a rebuild. Unset or blank means the defaults; `none` means nothing
// off-box at all. Entries are separated by commas or whitespace.
export function htmlBlockAllowedOrigins(
  value: string | undefined = process.env.HTML_BLOCK_ALLOWED_ORIGINS,
): string[] {
  const raw = value?.trim();
  if (!raw) return DEFAULT_HTML_BLOCK_ALLOWED_ORIGINS;
  if (raw.toLowerCase() === "none") return [];
  const origins: string[] = [];
  for (const entry of raw.split(/[\s,]+/)) {
    if (!entry) continue;
    const source = entry.replace(/\/+$/, "");
    if (HOST_SOURCE_RE.test(source)) {
      origins.push(source.toLowerCase());
    } else {
      warnOnce(`ignoring invalid HTML_BLOCK_ALLOWED_ORIGINS entry ${JSON.stringify(entry)}`);
    }
  }
  return origins;
}

export function htmlBlockCsp(origins: string[] = htmlBlockAllowedOrigins()): string {
  const list = origins.join(" ");
  const withInline = list ? `'unsafe-inline' ${list}` : "'unsafe-inline'";
  return [
    `sandbox ${HTML_BLOCK_SANDBOX.join(" ")}`,
    "default-src 'none'",
    `script-src ${withInline}`,
    `style-src ${withInline}`,
    `font-src ${list || "'none'"}`,
    "img-src https: data: blob:",
    "media-src https: data: blob:",
    `connect-src ${list || "'none'"}`,
  ].join("; ");
}

// Headers for every response the route sends, the 404s and 500s included, so
// nothing it returns can ever render on the app's origin outside the sandbox.
// No Referer, because a signed URL would hand its token to any site the block
// links to.
export function htmlBlockHeaders(): Record<string, string> {
  return {
    "Content-Security-Policy": htmlBlockCsp(),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "Cache-Control": "private, no-store",
  };
}

// A source that is already a full document is served as written. A fragment
// gets the minimal shell around it.
export function htmlBlockDocument(source: string): string {
  if (/^\s*(<!doctype\s|<html[\s>])/i.test(source)) return source;
  return [
    "<!doctype html>",
    '<html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "</head><body>",
    source,
    "</body></html>",
  ].join("\n");
}

export function htmlBlockResponse(source: string): Response {
  return new Response(htmlBlockDocument(source), {
    status: 200,
    headers: { ...htmlBlockHeaders(), "Content-Type": "text/html; charset=utf-8" },
  });
}

export function htmlBlockError(status: 404 | 500): Response {
  return new Response(status === 404 ? "Not found." : "Something went wrong.", {
    status,
    headers: { ...htmlBlockHeaders(), "Content-Type": "text/plain; charset=utf-8" },
  });
}

// --- Signed URLs ---------------------------------------------------------

// Long enough for a page someone leaves open to reload its frame, short enough
// that a leaked URL stops working the same day.
export const HTML_BLOCK_URL_TTL_SECONDS = 60 * 60;

function signingKey(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set; HTML block URLs can't be signed.");
  return secret;
}

function mac(blockId: number, expires: number): string {
  // The prefix keeps this MAC from ever matching one AUTH_SECRET signs for
  // another purpose.
  return createHmac("sha256", signingKey())
    .update(`colosseum:html-block:${blockId}:${expires}`)
    .digest("base64url");
}

// `<expiry seconds>.<hmac>`. Mint only after the caller has checked the viewer
// can read the block (loadVisibleBlock, or a share link's check).
export function signHtmlBlock(blockId: number, now: number = Date.now()): string {
  const expires = Math.floor(now / 1000) + HTML_BLOCK_URL_TTL_SECONDS;
  return `${expires}.${mac(blockId, expires)}`;
}

export function verifyHtmlBlockToken(
  blockId: number,
  token: string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!token) return false;
  const match = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return false;
  const expires = Number(match[1]);
  if (expires * 1000 <= now) return false;
  const given = Buffer.from(match[2]);
  const expected = Buffer.from(mac(blockId, expires));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// Where blocks are served from: HTML_BLOCK_ORIGIN when a hoster maps blocks to
// a separate domain, otherwise the app's own origin (a relative URL).
export function htmlBlockOrigin(value: string | undefined = process.env.HTML_BLOCK_ORIGIN): string {
  const raw = value?.trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
  } catch {
    // fall through
  }
  warnOnce(`ignoring invalid HTML_BLOCK_ORIGIN ${JSON.stringify(raw)}`);
  return "";
}

export function htmlBlockSrc(blockId: number, now: number = Date.now()): string {
  return `${htmlBlockOrigin()}/api/html/${blockId}?t=${signHtmlBlock(blockId, now)}`;
}

// --- Saving ----------------------------------------------------------------

// What a save hands back: the block, and the Tailwind compile error when its
// classes didn't compile. A compile error never fails the save. The source is
// stored and served either way, so the caller shows the error as a warning.
export type HtmlBlockSaved = { block: Column; tailwindError: string | null };

// Every step that follows a write of the source, on create and update alike:
// compile its Tailwind, then recapture its card picture in the background.
// The capture is imported lazily so puppeteer stays out of this module's graph,
// which the /api/html route loads.
async function afterHtmlSave(block: Column, html: string): Promise<HtmlBlockSaved> {
  const tailwindError = await compileHtmlBlockCss(block.id, html);
  void import("./screenshot").then((m) => m.triggerHtmlBlockCapture(block.id, block.created_by));
  return { block, tailwindError };
}

// The one save path for an HTML block's source. The add-block flow, the REST
// API and MCP all create and replace a block's source through these two
// functions, so the size cap, the permission checks, the block quota and the
// rate limit hold however the source arrives. Steps that have to follow every
// save (compiling Tailwind, capturing a screenshot) hook in here as well.

// Why a save was refused. `status` is the HTTP status the REST API answers
// with, matching what the other block types return for the same failure:
// 400 bad input, 403 no permission or over quota, 404 a block or channel the
// caller can't see, 422 a source over the size cap, 429 too many saves.
export class HtmlBlockSaveError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 422 | 429,
    message: string,
    readonly retryAfterSec?: number,
  ) {
    super(message);
    this.name = "HtmlBlockSaveError";
  }
}

// Saves per person per window, across create and update and every way in.
// Each save can write a megabyte, and the web app's server actions have no
// other limiter, so this is the one that holds for all of them. Generous
// enough for an agent revising a page, or an editor saving as someone types.
export const HTML_BLOCK_SAVE_LIMIT: RateLimitConfig = { limit: 30, windowMs: 60_000 };

const saves = createRateLimiter(() => HTML_BLOCK_SAVE_LIMIT);

export function checkHtmlSaveRate(userId: string, now: number = Date.now()): void {
  const result = saves.check(userId, now);
  if (!result.ok) {
    throw new HtmlBlockSaveError(
      429,
      "You're saving HTML blocks too quickly. Try again in a minute.",
      result.retryAfterSec,
    );
  }
}

function checkSource(html: unknown): string {
  if (typeof html !== "string" || !html.trim()) {
    throw new HtmlBlockSaveError(400, "`html` is required for an html block.");
  }
  if (htmlSourceTooLarge(html)) {
    throw new HtmlBlockSaveError(422, new HtmlBlockTooLargeError().message);
  }
  return html;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

// The document's own <title>, as a default block title when none is given.
export function htmlTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html.slice(0, 64 * 1024));
  if (!match) return null;
  const text = match[1]
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
      if (ref[0] !== "#") return ENTITIES[ref.toLowerCase()] ?? whole;
      const code =
        ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    })
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 200) : null;
}

// Create an HTML block in a channel. `title` defaults to the document's
// <title>. The caller must be able to add to the channel (open, or owner or
// member otherwise) and be under their block quota.
export async function createHtmlBlock(input: {
  userId: string;
  channelId: number;
  html: string;
  title?: string;
}): Promise<HtmlBlockSaved> {
  const html = checkSource(input.html);
  checkHtmlSaveRate(input.userId);

  const channel = await getChannel(input.channelId);
  const viewer = channel ? await resolveChannelViewer(channel, input.userId) : null;
  if (!channel || !viewer || !canReadChannel(channel, viewer)) {
    throw new HtmlBlockSaveError(404, "Not found.");
  }
  if (!canContributeChannel(channel, viewer)) {
    throw new HtmlBlockSaveError(403, "You do not have permission to add to this channel.");
  }
  try {
    await assertColumnQuota(input.userId);
  } catch (e) {
    throw new HtmlBlockSaveError(403, e instanceof Error ? e.message : "Block limit reached.");
  }

  const block = await uploadHtmlColumn({
    created_by: input.userId,
    channel_id: input.channelId,
    html,
    title: input.title?.trim() || htmlTitle(html) || undefined,
  });
  return afterHtmlSave(block, html);
}

// Replace an HTML block's source. The caller must be able to read the block's
// channel and be its owner or the block's creator, the same rule as any other
// block edit. Title, description and tags are edited the way they are on any
// block.
export async function updateHtmlBlock(input: {
  userId: string;
  blockId: number;
  html: string;
}): Promise<HtmlBlockSaved> {
  const html = checkSource(input.html);
  checkHtmlSaveRate(input.userId);

  const existing = await getColumn(input.blockId, { html: false });
  const channel = existing ? await getChannel(existing.channel_id) : null;
  if (
    !existing ||
    !channel ||
    !canReadChannel(channel, await resolveChannelViewer(channel, input.userId))
  ) {
    throw new HtmlBlockSaveError(404, "Not found.");
  }
  if (
    !canManageChannel(channel, await viewerScope(input.userId)) &&
    existing.created_by !== input.userId
  ) {
    throw new HtmlBlockSaveError(403, "You do not have permission to modify this block.");
  }
  if (existing.type !== "html") {
    throw new HtmlBlockSaveError(400, "That block isn't an html block.");
  }

  const block = await updateColumn(input.blockId, { text: html });
  return afterHtmlSave(block, html);
}
