"use server";

// The block modal's bookmark toggle. Each action resolves the caller from the
// session; the data layer checks the block is readable before saving, and every
// read re-checks it, so a column id from the client is never trusted.

import { getSessionUser } from "@/lib/auth";
import { viewerScope } from "./viewer";
import { isBlockSaved, saveBlock, unsaveBlock } from "./saved";

export async function isBlockSavedAction(columnId: number): Promise<boolean> {
  const user = await getSessionUser();
  if (!user) return false;
  return isBlockSaved(await viewerScope(user.id), columnId);
}

// Throws "Not found." for a block the caller can't read, the same message a
// missing block gets.
export async function saveBlockAction(columnId: number): Promise<void> {
  const user = await getSessionUser();
  if (!user) throw new Error("Not authenticated.");
  if (!(await saveBlock(await viewerScope(user.id), columnId))) {
    throw new Error("Not found.");
  }
}

export async function unsaveBlockAction(columnId: number): Promise<void> {
  const user = await getSessionUser();
  if (!user) throw new Error("Not authenticated.");
  await unsaveBlock(user.id, columnId);
}
