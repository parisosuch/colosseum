import { Skeleton } from "@/components/ui/skeleton";

// Instant-navigation shell for an html block's full page: the thin header over
// an empty frame, so the page doesn't flash the block permalink's layout first.
export default function Loading() {
  return (
    <div className="fixed inset-0 flex flex-col bg-background">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
        <Skeleton className="size-8" />
        <Skeleton className="h-4 w-48 max-w-full" />
      </div>
    </div>
  );
}
