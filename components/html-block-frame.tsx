import { HTML_BLOCK_SANDBOX } from "@/lib/html-block";

// The only way the app shows an HTML block: an <iframe> on the block's signed
// /api/html URL with the same sandbox flags the route's CSP sets. Either one
// alone keeps the document in an opaque origin; both together mean a mistake
// in one place doesn't reopen the viewer's session. `src` comes from
// htmlBlockSrc, minted after the caller's own visibility check.
export function HtmlBlockFrame({
  src,
  title,
  className,
}: {
  src: string;
  title: string;
  className?: string;
}) {
  return (
    <iframe
      src={src}
      title={title}
      sandbox={HTML_BLOCK_SANDBOX.join(" ")}
      referrerPolicy="no-referrer"
      loading="lazy"
      className={className}
    />
  );
}
