"use client";

import { ArrowUpRight, Code } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { HtmlBlockFrame } from "@/components/html-block-frame";
import { useShare } from "@/components/share-context";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { UserMadeBadge } from "@/components/user-made-badge";
import { htmlBlockFrameSrcAction } from "@/lib/colosseum/html-block-actions";

// An html block running live in the block modal: the sandboxed frame, with a
// bar above it that opens the block's full page. The frame's signed URL is
// asked for when the modal opens rather than shipped with the board, so it is
// minted after a fresh read check and is never older than the modal.
//
// Escape pressed inside the frame stays in the frame's document, so it can't
// close the modal. Tab and Shift+Tab still leave the frame, and the Open link
// just above it is the next stop back.
//
// `onEdit` adds an Edit button that opens the editor, for someone who may edit
// the block on a device that allows it. `version` changes after a save, which
// reloads the frame.
export function HtmlBlockLive({
  blockId,
  title,
  fullPageHref,
  onEdit,
  onEditWarm,
  version = 0,
}: {
  blockId: number;
  title: string;
  fullPageHref: string;
  onEdit?: () => void;
  onEditWarm?: () => void;
  version?: number;
}) {
  const shareToken = useShare()?.token;
  // undefined while the URL is on its way; null when the block can't be shown.
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  // Bumped by "Try again" to ask for a fresh URL.
  const [attempt, setAttempt] = useState(0);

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
  }, [blockId, shareToken, attempt, version]);

  return (
    <div className="flex h-[70vh] w-full flex-col gap-2 md:h-full">
      <div className="flex shrink-0 items-center justify-between gap-3">
        <UserMadeBadge />
        <div className="flex shrink-0 items-center gap-2">
          {onEdit ? (
            <Button
              variant="outline"
              size="sm"
              onClick={onEdit}
              onPointerEnter={onEditWarm}
              onFocus={onEditWarm}
            >
              <Code className="size-3.5" aria-hidden />
              Edit HTML
            </Button>
          ) : null}
          <Button asChild variant="outline" size="sm">
            <Link href={fullPageHref}>
              Open full page
              <ArrowUpRight className="size-3.5" aria-hidden />
            </Link>
          </Button>
        </div>
      </div>
      {src ? (
        <HtmlBlockFrame
          key={`${src}#${version}`}
          src={src}
          title={title}
          className="min-h-0 w-full flex-1 rounded-md border bg-white"
        />
      ) : src === null ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-md border border-dashed p-6 text-center">
          <p className="text-sm text-muted-foreground">Unable to load this block.</p>
          <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
            Try again
          </Button>
        </div>
      ) : (
        <Skeleton role="status" aria-label="Loading block" className="min-h-0 w-full flex-1" />
      )}
    </div>
  );
}
