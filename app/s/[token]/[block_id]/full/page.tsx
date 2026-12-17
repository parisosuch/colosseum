import type { Metadata } from "next";
import { redirect } from "next/navigation";

import HtmlArtifact from "@/components/html-artifact";
import PageHeader from "@/components/page-header";
import ShareUnavailable from "@/components/share-unavailable";
import { artifactPath } from "@/lib/artifact-route";
import { previewKey } from "@/lib/block-preview";
import { blockPreviewMeta } from "@/lib/colosseum/block-meta";
import { getColumn } from "@/lib/colosseum/column";
import { getScreenshot } from "@/lib/colosseum/screenshot-data";
import { type ResolvedShare, shareCoversBlock } from "@/lib/colosseum/share-link";
import { loadShare, shareOwnerHandle } from "@/lib/colosseum/share-page";

// An html block's full page under a share link: /s/<token>/<block_id>/full,
// the counterpart of /handle/channel/block/full. Any block the link covers
// opens here; anything else is not found.

type ShareArtifactParams = { params: Promise<{ token: string; block_id: string }> };

async function sharedBlock(share: ResolvedShare, raw: string) {
  const id = parseInt(raw, 10);
  if (Number.isNaN(id)) return null;
  const block = await getColumn(id);
  return block && shareCoversBlock(share, block) ? block : null;
}

export async function generateMetadata({ params }: ShareArtifactParams): Promise<Metadata> {
  const { token, block_id } = await params;
  const share = await loadShare(token);
  const block = share ? await sharedBlock(share, block_id) : null;
  if (!share || !block || block.type !== "html") {
    return { title: "Colosseum", robots: { index: false, follow: false } };
  }
  const key = previewKey(block);
  const preview = key ? await getScreenshot(key) : null;
  return blockPreviewMeta({
    column: block,
    channel: share.channel,
    handle: await shareOwnerHandle(share.channel.owned_by),
    previewUrl: preview?.image_url ?? null,
    shareUrl: artifactPath(`/s/${token}`, block.id),
  });
}

export default async function ShareArtifactPage({ params }: ShareArtifactParams) {
  const { token, block_id } = await params;
  const share = await loadShare(token);
  if (!share) return <ShareUnavailable />;

  const block = await sharedBlock(share, block_id);
  if (!block) {
    return (
      <div className="w-full p-6 sm:p-12 space-y-8">
        <PageHeader crumbs={[{ label: "column" }]} />
        <p className="text-muted-foreground">This column doesn&apos;t exist.</p>
      </div>
    );
  }
  if (block.type !== "html") redirect(`/s/${token}/${block.id}`);

  // A channel link's board is where the modal that led here lives. A block
  // link has no board, and its root page is the block itself.
  const channelLink = share.link.block_id == null;
  return (
    <HtmlArtifact
      column={block}
      channelTitle={share.channel.title}
      channelHref={channelLink ? `/s/${token}` : undefined}
      backHref={channelLink ? `/s/${token}?block=${block.id}` : `/s/${token}`}
    />
  );
}
