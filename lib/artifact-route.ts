// An html block's full page: /<handle>/<channel>/<block>/full, or
// /s/<token>/<block>/full under a share link.

const ARTIFACT_PATH = /^\/(?:[^/]+\/\d+|s\/[^/]+)\/\d+\/full\/?$/;

// `channelPath` is where the block's channel lives: /<handle>/<channel>, or a
// share link's /s/<token>.
export function artifactPath(channelPath: string, blockId: number): string {
  return `${channelPath.replace(/\/$/, "")}/${blockId}/full`;
}

// The page runs full-bleed under its own thin header, so the root layout drops
// the nav bar, footer and mobile bottom bar there, as it does on the canvas.
export function isArtifactPath(pathname: string | null): boolean {
  return pathname !== null && ARTIFACT_PATH.test(pathname);
}
