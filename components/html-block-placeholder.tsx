import { CodeXml } from "lucide-react";

// An html block's card when it has no picture: the capture failed, or the
// stored image didn't load. The mark alone, centred, so it fits the grid's
// square and the list's 40px thumb alike; the block's title sits beside or
// under the card in both.
export function HtmlBlockPlaceholder() {
  return (
    <div className="grid size-full place-items-center text-muted-foreground">
      <CodeXml className="size-6" aria-hidden />
    </div>
  );
}
