"use server";

// The block modal's live preview of an html block. The frame's URL is signed
// per request after the read check, never shipped with the board, because a
// signature outlives nothing but its hour and a board can stay open longer.

import { htmlBlockFrameSrc } from "./html-block-view";

export async function htmlBlockFrameSrcAction(
  blockId: number,
  shareToken?: string | null,
): Promise<string | null> {
  return htmlBlockFrameSrc(blockId, shareToken);
}
