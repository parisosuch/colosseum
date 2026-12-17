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

// Pasted text that is a whole HTML document, which the add-block flow offers
// as an HTML block rather than a text block. A fragment stays text.
export function isHtmlDocument(text: string): boolean {
  return /^\s*<(!doctype\s+html|html)[\s>]/i.test(text);
}

// A dropped or picked .html file. Browsers report text/html for these, but the
// name decides when the type is missing.
export function isHtmlFile(file: { name: string; type: string }): boolean {
  return file.type === "text/html" || /\.html?$/i.test(file.name);
}

// The title to send with an uploaded .html file: none when the page has its
// own <title> (the server uses that), otherwise the file name without `.html`.
export function htmlFileTitle(name: string, html: string): string | undefined {
  if (/<title[^>]*>\s*[^<\s]/i.test(html)) return undefined;
  return name.replace(/\.html?$/i, "") || undefined;
}

// What to tell someone whose block saved but whose Tailwind classes didn't
// compile. The block still renders, without the Tailwind styles.
export function tailwindErrorMessage(error: string, done: "added" | "saved" = "added"): string {
  return `Block ${done} without its Tailwind styles. Tailwind couldn't compile the page's classes: ${error}`;
}

// What the editor starts a new block from: a whole document, so a <head> or a
// script added to it lands where it would in a file.
export const NEW_HTML_BLOCK_SOURCE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
  </head>
  <body class="p-8 font-sans">
    <h1 class="text-2xl font-semibold">Hello</h1>
  </body>
</html>
`;
