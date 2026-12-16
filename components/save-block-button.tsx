"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { ArrowRight, Bookmark } from "lucide-react";
import { toast } from "sonner";

import {
  isBlockSavedAction,
  saveBlockAction,
  unsaveBlockAction,
} from "@/lib/colosseum/saved-actions";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

// The block modal's bookmark: saves the block to the viewer's Saved page, or
// takes it off. Asks the server whether the block is saved when it mounts, so
// none of the modal's callers have to thread that through; the parent keys it
// by block id, which re-asks on prev/next. Disabled until the answer is in, so
// a click can't act on a guess.
//
// `onViewSaved` closes whatever the button sits in when the toast's "View
// saved" is pressed on /saved itself, where there is nowhere to navigate.
export function SaveBlockButton({
  columnId,
  onViewSaved,
}: {
  columnId: number;
  onViewSaved?: () => void;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    isBlockSavedAction(columnId)
      .then((s) => {
        if (live) setSaved(s);
      })
      .catch(() => {
        if (live) setSaved(false);
      });
    return () => {
      live = false;
    };
  }, [columnId]);

  const toggle = async () => {
    if (saved === null || busy) return;
    const next = !saved;
    // Optimistic: the icon flips on press and flips back if the server refuses.
    setSaved(next);
    setBusy(true);
    try {
      if (next) {
        await saveBlockAction(columnId);
        toast("Saved for later", {
          action: {
            label: (
              <>
                View saved
                <ArrowRight aria-hidden />
              </>
            ),
            onClick: () => {
              // Already on /saved, pushing it does nothing: close the modal and
              // refresh the list so the new save shows. Anywhere else the
              // navigation unmounts the modal, and closing it first would let
              // the channel board's URL sync push its own entry over ours.
              if (pathname === "/saved") {
                onViewSaved?.();
                router.refresh();
              } else {
                router.push("/saved");
              }
            },
          },
        });
      } else {
        await unsaveBlockAction(columnId);
        toast("Removed from saved");
      }
    } catch {
      setSaved(!next);
      toast.error(next ? "Couldn’t save this block." : "Couldn’t remove this block.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          // A toggle keeps one name; aria-pressed carries the state.
          aria-label="Save for later"
          aria-pressed={saved ?? false}
          disabled={saved === null}
          onClick={toggle}
        >
          <Bookmark className={cn(saved && "fill-current")} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{saved ? "Remove from saved" : "Save for later"}</TooltipContent>
    </Tooltip>
  );
}
