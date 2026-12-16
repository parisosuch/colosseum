// The parts of the HTML block policy the browser needs as well as the server:
// the sandbox flags an embedding <iframe> carries, and the size cap. The
// server-only half (CSP, network allowlist, signed URLs) is in
// lib/colosseum/html-block.ts, which builds its `sandbox` directive from the
// same list so the header and the attribute can't drift apart.

// What a block's document may do. `allow-same-origin` is absent on purpose:
// without it the document gets an opaque origin, so its scripts can't read the
// app's cookies or storage, call the app as the viewer, or reach the page that
// embeds it. Adding it would undo the whole isolation.
export const HTML_BLOCK_SANDBOX = [
  "allow-scripts",
  "allow-forms",
  "allow-popups",
  "allow-popups-to-escape-sandbox",
  "allow-modals",
] as const;

// Largest source an HTML block may hold, in UTF-8 bytes. Enforced on every
// server write path (lib/colosseum/column.ts); clients may check it first to
// give a clearer message.
export const HTML_BLOCK_MAX_BYTES = 1024 * 1024;

export function htmlSourceBytes(source: string): number {
  return new TextEncoder().encode(source).length;
}

export function htmlSourceTooLarge(source: string): boolean {
  // A UTF-8 character is at most 3 bytes per UTF-16 unit, so short sources
  // skip the encode.
  if (source.length * 3 <= HTML_BLOCK_MAX_BYTES) return false;
  return htmlSourceBytes(source) > HTML_BLOCK_MAX_BYTES;
}
