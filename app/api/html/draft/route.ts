// Serves the HTML editor's unsaved source as a document: POST /api/html/draft.
//
// The editor submits a form into its preview frame on every pause in typing.
// The response is built by the same functions as /api/html/<id> (the shell,
// the Tailwind compile and its injection, and the headers with the sandbox
// CSP), so the preview renders exactly what a save would serve.
//
// Who may post, and from where, is explained beside the token code in
// lib/colosseum/html-block.ts. Anything else gets the sandboxed 404, so a
// draft never renders on this origin without the CSP.

import { NextRequest } from "next/server";

import {
  assertCanEditHtmlBlock,
  htmlBlockDocument,
  htmlBlockError,
  htmlBlockResponse,
  htmlDraftRequestAllowed,
  verifyHtmlDraftToken,
} from "@/lib/colosseum/html-block";
import { compileHtmlTailwind, injectTailwindCss } from "@/lib/colosseum/html-tailwind";
import { HTML_BLOCK_MAX_BYTES, htmlSourceTooLarge } from "@/lib/html-block";
import { logError } from "@/lib/log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// The source cap, plus room for the multipart framing and the token. Doubled
// because a form post sends every line break as CRLF.
const MAX_REQUEST_BYTES = 2 * HTML_BLOCK_MAX_BYTES + 64 * 1024;

// The request body, or null once it passes `max` bytes. Read as a stream so an
// oversized post (with or without a Content-Length) is never buffered whole.
async function readCapped(req: NextRequest, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(req.headers.get("content-length")) > max) return null;
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = req.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      void reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

export async function POST(req: NextRequest) {
  if (!htmlDraftRequestAllowed(req.headers)) return htmlBlockError(404);

  try {
    const body = await readCapped(req, MAX_REQUEST_BYTES);
    if (!body) return htmlBlockError(413);
    let form: FormData;
    try {
      form = await new Response(body, {
        headers: { "content-type": req.headers.get("content-type") ?? "" },
      }).formData();
    } catch {
      return htmlBlockError(404);
    }
    const scope = verifyHtmlDraftToken(form.get("t"));
    const field = form.get("html");
    if (!scope || typeof field !== "string") return htmlBlockError(404);
    // Undo the form's CRLF line breaks, so the size check and the Tailwind
    // compile see the source the editor holds. (The HTML parser reads the two
    // the same way.)
    const html = field.replace(/\r\n/g, "\n");
    if (htmlSourceTooLarge(html)) return htmlBlockError(413);
    if (scope.blockId != null) {
      try {
        await assertCanEditHtmlBlock(scope.userId, scope.blockId);
      } catch {
        return htmlBlockError(404);
      }
    }

    const { css } = await compileHtmlTailwind(html);
    return htmlBlockResponse(injectTailwindCss(htmlBlockDocument(html), css));
  } catch (e) {
    logError("html.draft", "failed to serve an html draft", e);
    return htmlBlockError(500);
  }
}

// A draft has no address to open. Answered here so this, too, carries the CSP.
export function GET() {
  return htmlBlockError(404);
}
