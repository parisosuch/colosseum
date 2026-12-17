import { Metadata } from "next";
import { redirect } from "next/navigation";

import HtmlArtifact from "@/components/html-artifact";
import PageHeader from "@/components/page-header";
import { artifactPath } from "@/lib/artifact-route";
import { previewKey } from "@/lib/block-preview";
import { blockPreviewMeta } from "@/lib/colosseum/block-meta";
import { loadVisibleBlock } from "@/lib/colosseum/block-access";
import { getScreenshot } from "@/lib/colosseum/screenshot-data";

// An html block's full page, like a Claude artifact's: /handle/channel/block/full.
// Any other block type has nothing to run full-bleed and goes to its permalink.

type ArtifactPageParams = {
  params: Promise<{ handle: string; channel_id: string; block_id: string }>;
};

export async function generateMetadata({ params }: ArtifactPageParams): Promise<Metadata> {
  const { handle, channel_id, block_id } = await params;
  const found = await loadVisibleBlock(parseInt(channel_id, 10), parseInt(block_id, 10));
  if (!found || found.column.type !== "html") {
    return { title: "Column not found · Colosseum" };
  }
  // The unfurl shows the block's captured picture, the same one its card shows.
  const key = previewKey(found.column);
  const preview = key ? await getScreenshot(key) : null;
  return blockPreviewMeta({
    column: found.column,
    channel: found.channel,
    handle,
    previewUrl: preview?.image_url ?? null,
    path: artifactPath(`/${handle}/${found.channel.id}`, found.column.id),
  });
}

export default async function ArtifactPage({ params }: ArtifactPageParams) {
  const { handle, channel_id, block_id } = await params;
  const found = await loadVisibleBlock(parseInt(channel_id, 10), parseInt(block_id, 10));

  if (!found) {
    return (
      <div className="w-full p-6 sm:p-12 space-y-8">
        <PageHeader crumbs={[{ label: "column" }]} />
        <p className="text-muted-foreground">This column doesn&apos;t exist.</p>
      </div>
    );
  }

  const { column, channel } = found;
  const channelPath = `/${handle}/${channel.id}`;
  if (column.type !== "html") redirect(`${channelPath}/${column.id}`);

  return (
    <HtmlArtifact
      column={column}
      channelTitle={channel.title}
      channelHref={channelPath}
      // Back to the board with this block's modal open, which is where the
      // Open button that led here sits.
      backHref={`${channelPath}?block=${column.id}`}
    />
  );
}
