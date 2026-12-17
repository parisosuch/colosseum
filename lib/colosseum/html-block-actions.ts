"use server";

// The block modal's live preview of an html block, and the in-app editor. The
// frame's URL is signed per request after the read check, never shipped with
// the board, because a signature outlives nothing but its hour and a board can
// stay open longer.

import { getSessionUser } from "@/lib/auth";
import {
  HTML_BLOCK_URL_TTL_SECONDS,
  HtmlBlockSaveError,
  assertCanEditHtmlBlock,
  htmlDraftUrl,
  signHtmlDraft,
  updateHtmlBlock,
} from "./html-block";
import { htmlBlockFrameSrc } from "./html-block-view";

export async function htmlBlockFrameSrcAction(
  blockId: number,
  shareToken?: string | null,
): Promise<string | null> {
  return htmlBlockFrameSrc(blockId, shareToken);
}

// Where the editor posts its draft, and the token that lets it.
export type HtmlDraftAccess = { url: string; token: string; expiresAt: number };

// Failures come back as values, not throws, because a server action's thrown
// message is replaced with a generic one in production, and these messages
// are what the editor shows.
export type HtmlEditorResult<T> = { ok: true; value: T } | { ok: false; error: string };

async function editorCall<T>(run: (userId: string) => Promise<T>): Promise<HtmlEditorResult<T>> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Sign in to edit HTML blocks." };
  try {
    return { ok: true, value: await run(user.id) };
  } catch (e) {
    if (e instanceof HtmlBlockSaveError) return { ok: false, error: e.message };
    throw e;
  }
}

function draftAccess(userId: string, blockId: number | null): HtmlDraftAccess {
  const now = Date.now();
  return {
    url: htmlDraftUrl(),
    token: signHtmlDraft({ userId, blockId }, now),
    expiresAt: now + HTML_BLOCK_URL_TTL_SECONDS * 1000,
  };
}

// Opens the editor on an existing block: its source and a draft token, after
// the same edit check a save makes.
export async function openHtmlEditorAction(
  blockId: number,
): Promise<HtmlEditorResult<{ source: string; draft: HtmlDraftAccess }>> {
  return editorCall(async (userId) => {
    const block = await assertCanEditHtmlBlock(userId, blockId);
    return { source: block.text ?? "", draft: draftAccess(userId, blockId) };
  });
}

// A draft token on its own: for a block that doesn't exist yet (null), or a
// fresh one when an open editor's token is close to expiring.
export async function htmlDraftAccessAction(
  blockId: number | null,
): Promise<HtmlEditorResult<HtmlDraftAccess>> {
  return editorCall(async (userId) => {
    if (blockId != null) await assertCanEditHtmlBlock(userId, blockId);
    return draftAccess(userId, blockId);
  });
}

// Saves the editor's source through the one HTML save path, which compiles
// Tailwind and recaptures the card picture. `savedAt` is the server's clock
// from before the write, so a board can tell the new picture from the one it
// already has.
export async function saveHtmlBlockAction(
  blockId: number,
  html: string,
): Promise<HtmlEditorResult<{ tailwindError: string | null; savedAt: string }>> {
  return editorCall(async (userId) => {
    const savedAt = new Date().toISOString();
    const { tailwindError } = await updateHtmlBlock({ userId, blockId, html });
    return { tailwindError, savedAt };
  });
}
