"use client";

import { useOptimistic, useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

// Explore's "Hide my posts". The setting lives in the URL (`?mine=hide`) so it
// survives a reload and travels with a shared link; the page reads it and the
// filtering happens in the feed query, never here. The box flips at once while
// the filtered page loads behind it.
export function HideMineToggle({ hideMine }: { hideMine: boolean }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [checked, setChecked] = useOptimistic(hideMine);

  const toggle = (next: boolean) => {
    const params = new URLSearchParams(searchParams);
    if (next) params.set("mine", "hide");
    else params.delete("mine");
    const query = params.toString();
    startTransition(() => {
      setChecked(next);
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    });
  };

  return (
    // The Label is the hit area, so the row reaches 44px under a finger.
    <Label
      htmlFor="hide-mine"
      className="-mx-2 flex min-h-9 coarse:min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-muted/50"
      aria-busy={pending}
    >
      <Checkbox id="hide-mine" checked={checked} onCheckedChange={(c) => toggle(c === true)} />
      <span>Hide my posts</span>
    </Label>
  );
}
