// Serves an HTML block's source as a document: /api/html/<id>.
//
// Every response, the 404s and 500s included, carries the sandbox CSP from
// lib/colosseum/html-block.ts, so the document runs in an opaque origin and
// can't act as the viewer. Embedding pages also put the same flags on the
// <iframe> (components/html-block-frame.tsx).
//
// Access never comes from cookies. A block in a channel anyone can read is
// served as is. Any other block needs `?t=`, a short-lived signature the
// embedding page mints after its own visibility check, which keeps working
// when HTML_BLOCK_ORIGIN puts blocks on a domain the session cookie never
// reaches. A miss is a 404 either way, so a private block's existence never
// leaks.

import { NextRequest } from "next/server";

import { canReadChannel, getChannel, SIGNED_OUT } from "@/lib/colosseum/channel";
import { getColumn } from "@/lib/colosseum/column";
import {
  htmlBlockDocument,
  htmlBlockError,
  htmlBlockResponse,
  verifyHtmlBlockToken,
} from "@/lib/colosseum/html-block";
import { htmlBlockTailwindCss, injectTailwindCss } from "@/lib/colosseum/html-tailwind";
import { logError } from "@/lib/log";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^\d{1,15}$/.test(id)) return htmlBlockError(404);
  const blockId = Number(id);

  try {
    const column = await getColumn(blockId, { html: false });
    if (!column || column.type !== "html") return htmlBlockError(404);

    if (!verifyHtmlBlockToken(blockId, req.nextUrl.searchParams.get("t"))) {
      const channel = await getChannel(column.channel_id);
      if (!channel || !canReadChannel(channel, { ...SIGNED_OUT, isChannelMember: false })) {
        return htmlBlockError(404);
      }
    }

    // Tailwind compiled at save time, inlined so the block never needs the
    // CDN script. A document that already starts with a doctype passes
    // through htmlBlockResponse unchanged.
    const source = column.text ?? "";
    const css = await htmlBlockTailwindCss(blockId, source);
    return htmlBlockResponse(injectTailwindCss(htmlBlockDocument(source), css));
  } catch (e) {
    logError("html.GET", `failed to serve html block ${blockId}`, e);
    return htmlBlockError(500);
  }
}
