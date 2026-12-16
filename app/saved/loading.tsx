import { Skeleton } from "@/components/ui/skeleton";

// Instant-navigation shell for the Saved page, mirroring saved-view's rhythm:
// the breadcrumb, the blurb, then a centred gap-16 column of cards.
export default function Loading() {
  return (
    <div className="w-full flex-1 p-6 sm:p-12 space-y-8">
      <div className="flex h-8 items-center sm:h-10">
        <Skeleton className="h-7 w-32" />
      </div>

      <Skeleton className="h-5 w-80 max-w-full" />

      <div className="flex flex-col items-center gap-16">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="mx-auto flex w-full max-w-md flex-col gap-4">
            <div className="flex flex-col items-center gap-1">
              <Skeleton className="h-8 w-64 max-w-full" />
              <Skeleton className="h-3 w-24" />
            </div>
            <Skeleton className="aspect-square w-full rounded-lg" />
          </div>
        ))}
      </div>
    </div>
  );
}
