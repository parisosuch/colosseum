import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

import { HTML_BLOCK_SANDBOX } from "@/lib/html-block";
import { logInfo } from "@/lib/log";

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
