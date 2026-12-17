"use client";

import { usePathname } from "next/navigation";

import { isArtifactPath } from "@/lib/artifact-route";
import { isCanvasPath } from "@/lib/canvas/route";
// Loaded with the root layout so its popstate listener is added before Next's.
import "@/lib/canvas/popstate-gate";
import { HERO_ROUTES } from "@/lib/hero-routes";

// The nav is rendered on the server in the root layout; this drops it on the
// hero routes, the canvas page and an html block's full page without threading
// the pathname through a server component.
export function NavBarGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return HERO_ROUTES.has(pathname) || isCanvasPath(pathname) || isArtifactPath(pathname)
    ? null
    : children;
}

// The mobile bottom bar stays on the canvas: at phone width it's where
// notifications and the account menu live, there as on every other page. An
// html block's full page gives the whole viewport to the block instead.
export function MobileBarGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  return HERO_ROUTES.has(pathname) || isArtifactPath(pathname) ? null : children;
}
