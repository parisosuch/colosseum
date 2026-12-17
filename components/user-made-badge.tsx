// Marks a page as made by someone on Colosseum, not by Colosseum. Shown over
// every live html block, since the block can draw anything, including
// something that looks like the app.
export function UserMadeBadge() {
  return (
    <span className="shrink-0 whitespace-nowrap rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
      User-made
    </span>
  );
}
