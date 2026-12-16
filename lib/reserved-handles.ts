// Handles nobody can take, because a page already lives at /{handle}.
//
// Profiles and groups are served from app/[handle], and Next.js matches a
// static segment before a dynamic one, so an account holding one of these
// handles would have a profile no link can reach. Every top-level static
// segment under app/ belongs here; reserved-handles.test.ts reads app/ and
// fails when one is missing. `saved` is listed ahead of its route landing.
//
// Pure data, no imports, so client forms can use it alongside validateHandle.
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "admin",
  "api",
  "auth",
  "changelog",
  "developers",
  "explore",
  "groups",
  "invites",
  "notifications",
  "offline",
  "s",
  "saved",
  "settings",
  "users",
]);

// Case-insensitive, so the check holds even where the caller hasn't
// normalized the handle yet.
export function isReservedHandle(handle: string): boolean {
  return RESERVED_HANDLES.has(handle.trim().toLowerCase());
}
