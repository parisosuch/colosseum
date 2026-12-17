"use client";

import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { HtmlBlockFrame } from "@/components/html-block-frame";
import { useShare } from "@/components/share-context";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { htmlBlockFrameSrcAction } from "@/lib/colosseum/html-block-actions";

// An html block running live in the block modal: the sandboxed frame, with a
// bar above it that opens the block's full page. The frame's signed URL is
// asked for when the modal opens rather than shipped with the board, so it is
// minted after a fresh read check and is never older than the modal.
export function HtmlBlockLive({
  blockId,
  title,
  fullPageHref,
}: {
  blockId: number;
  title: string;
  fullPageHref: string;
}) {
  const shareToken = useShare()?.token;
  // undefined while the URL is on its way; null when the block can't be shown.
  const [src, setSrc] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    setSrc(undefined);
    htmlBlockFrameSrcAction(blockId, shareToken)
      .then((next) => {
        if (!cancelled) setSrc(next);
      })
      .catch((e) => {
        console.error(e);
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [blockId, shareToken]);

  return (
    <div className="flex h-[70vh] w-full flex-col gap-2 md:h-full">
      <div className="flex shrink-0 items-center justify-between gap-3">
        <p className="min-w-0 truncate text-caption">Made by a Colosseum user</p>
        <Button asChild variant="outline" size="sm" className="shrink-0">
          <Link href={fullPageHref}>
            Open
            <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        </Button>
      </div>
      {src ? (
        <HtmlBlockFrame
          src={src}
          title={title}
          className="min-h-0 w-full flex-1 rounded-md border bg-white"
        />
      ) : src === null ? (
        <div className="grid min-h-0 flex-1 place-items-center rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
          This page couldn&apos;t be loaded.
        </div>
      ) : (
        <Skeleton className="min-h-0 w-full flex-1" />
      )}
    </div>
  );
}
