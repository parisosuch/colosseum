import { ChevronLeft } from "lucide-react";
import Link from "next/link";

import { HtmlBlockFrame } from "@/components/html-block-frame";
import { UserMadeBadge } from "@/components/user-made-badge";
import { blockLabel } from "@/lib/colosseum/block-meta";
import type { Column } from "@/lib/colosseum/column";
import { htmlBlockSrc } from "@/lib/colosseum/html-block";

// An html block's full page: the block full-bleed in its sandboxed frame under
// one thin header. The header says what the page is (the block's title), where
// it lives (its channel, which the back link returns to) and that someone on
// Colosseum made it, since the frame below can draw anything at all, including
// something that looks like the app.
//
// Fixed to the viewport rather than laid into the root layout's scroll region:
// the frame scrolls itself, and the layout's nav, footer and mobile bar are
// dropped on this route (see lib/artifact-route.ts).
//
// Access is the caller's to check, which is what minting the signed URL needs.
export default function HtmlArtifact({
  column,
  channelTitle,
  channelHref,
  backHref,
}: {
  column: Column;
  channelTitle: string;
  // Where the channel's name links. Absent for a share link that covers only
  // this block, which has no board to show.
  channelHref?: string;
  backHref: string;
}) {
  const label = blockLabel(column);
  return (
    <div className="fixed inset-0 flex flex-col bg-background">
      <header className="flex shrink-0 items-center gap-2 border-b pl-[max(0.5rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] pt-[env(safe-area-inset-top)]">
        <Link
          href={backHref}
          aria-label={`Back to ${channelTitle}`}
          className="focus-ring grid size-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground coarse:size-11"
        >
          <ChevronLeft className="size-5" aria-hidden />
        </Link>
        <div className="flex min-w-0 flex-1 flex-col py-1.5">
          {/* Wraps rather than truncates: the header is the only place on the
              page the full title appears. */}
          <h1 className="break-words text-sm font-medium leading-snug">{label}</h1>
          <p className="truncate text-xs leading-snug text-muted-foreground">
            {column.created_by_handle ? (
              <>
                By{" "}
                <Link href={`/${column.created_by_handle}`} className="hover:underline">
                  @{column.created_by_handle}
                </Link>{" "}
              </>
            ) : null}
            in{" "}
            {channelHref ? (
              <Link href={channelHref} className="hover:underline">
                {channelTitle}
              </Link>
            ) : (
              channelTitle
            )}
          </p>
        </div>
        <UserMadeBadge />
      </header>
      <main className="flex min-h-0 flex-1">
        <HtmlBlockFrame
          src={htmlBlockSrc(column.id)}
          title={label}
          className="min-h-0 w-full flex-1 bg-white"
        />
      </main>
    </div>
  );
}
