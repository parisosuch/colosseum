// Absolute links to a channel's and a block's pages, for API and MCP results
// that leave the app. Built from BETTER_AUTH_URL, the deployment's public URL,
// which the share links and notification emails use as well. Free of database
// imports so it can be tested on its own.
import { artifactPath } from "./artifact-route";

export function appBaseUrl(): string {
  return (process.env.BETTER_AUTH_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
}

export function siteUrl(path: string): string {
  return `${appBaseUrl()}${path}`;
}

// The handle is the channel owner's (a person or a group), which is not
// necessarily whoever added the block.
function channelPath(ownerHandle: string, channelId: number): string {
  return `/${encodeURIComponent(ownerHandle)}/${channelId}`;
}

export function channelPageUrl(ownerHandle: string, channelId: number): string {
  return siteUrl(channelPath(ownerHandle, channelId));
}

export type BlockPageUrls = {
  // The block's own page. Named apart from `url`, which a url block already
  // uses for the link it points at.
  page_url: string;
  // The full-page view of an html block, null for every other type.
  full_page_url: string | null;
};

export function blockPageUrls(
  block: { id: number; type: string; channel_id: number },
  ownerHandle: string,
): BlockPageUrls {
  const base = channelPath(ownerHandle, block.channel_id);
  return {
    page_url: siteUrl(`${base}/${block.id}`),
    full_page_url: block.type === "html" ? siteUrl(artifactPath(base, block.id)) : null,
  };
}
