import { HTML_BLOCK_SANDBOX } from "@/lib/html-block";

// The only way the app shows an HTML block: an <iframe> on the block's signed
// /api/html URL with the same sandbox flags the route's CSP sets. Either one
// alone keeps the document in an opaque origin; both together mean a mistake
// in one place doesn't reopen the viewer's session. `src` comes from
// htmlBlockSrc, minted after the caller's own visibility check.
//
// The editor's preview passes `name` and no `src` instead: it fills the frame
// by posting a form to /api/html/draft with the frame as the form's target.
export function HtmlBlockFrame({
  src,
  name,
  title,
  className,
  onLoad,
}: {
  src?: string;
  name?: string;
  title: string;
  className?: string;
  onLoad?: () => void;
}) {
  return (
    <iframe
      src={src}
      name={name}
      title={title}
      sandbox={HTML_BLOCK_SANDBOX.join(" ")}
      referrerPolicy="no-referrer"
      loading={src ? "lazy" : undefined}
      className={className}
      onLoad={onLoad}
    />
  );
}
