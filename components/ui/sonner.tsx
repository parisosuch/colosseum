"use client";

import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useTheme } from "next-themes";
import { Toaster as Sonner, type ToasterProps } from "sonner";

import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";

// A toast's action button is the app's small outline Button. Sonner styles its
// own [data-button] with three-attribute selectors (a 24px pill filled with the
// text color, 12px type, a 4px radius), which outrank a utility class, so the
// properties both sides set are flagged important to let the Button's win.
// The label side keeps 12px of padding and the trailing icon side 10px, which
// is what makes the two look even.
const ACTION_BUTTON = cn(
  buttonVariants({ variant: "outline", size: "sm" }),
  "!h-8 !rounded-md !border !border-solid !border-input !bg-background !pl-3 !pr-2.5 !text-xs !font-medium !text-foreground hover:!bg-accent hover:!text-accent-foreground focus-visible:!ring-2 gap-1.5 [&_svg]:!size-3.5",
);

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();

  return (
    // No richColors: it paints the surface from sonner's own palette, which is
    // hardcoded hsl() in node_modules and so answers neither the theme tokens
    // nor the prefers-contrast block in app/globals.css. Toasts instead sit on
    // the app's popover surface like every other floating panel, and the type
    // icons below carry the semantics — error on the same red as inline form
    // errors, so one red means danger everywhere.
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      // Both offsets, not just the mobile one: sonner's mobile breakpoint
      // (600px) sits below the one that hides the bottom bar (640px), so the
      // desktop offset is what applies in between while the bar is still on
      // screen. --toast-offset-bottom resolves per breakpoint and per whether
      // the bar is mounted; see app/globals.css.
      offset={{ bottom: "var(--toast-offset-bottom)" }}
      mobileOffset={{ bottom: "var(--toast-offset-bottom)" }}
      icons={{
        success: <CircleCheckIcon className="size-4 text-emerald-500" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4 text-amber-500" />,
        error: <OctagonXIcon className="size-4 text-destructive-text" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      // hsl(), not the bare token: --popover and friends hold a raw "0 0% 100%"
      // triplet, so handing sonner the var directly produced an invalid value
      // and the declaration was dropped. Every call site is typed, so with
      // richColors on nothing read --normal-* and the breakage stayed hidden.
      toastOptions={{
        classNames: {
          // Geist like the rest of the app (sonner sets its own system stack on
          // the list), 14px body text, and 12px between the message and an
          // action instead of sonner's 6px.
          toast: "!font-sans !gap-3",
          title: "!text-sm",
          actionButton: ACTION_BUTTON,
        },
      }}
      style={
        {
          // A modal Radix dialog sets pointer-events: none on <body> while it
          // is open, and the toaster lives outside the dialog, so it inherited
          // that and every click fell through to the dialog underneath.
          pointerEvents: "auto",
          "--normal-bg": "hsl(var(--popover))",
          "--normal-text": "hsl(var(--popover-foreground))",
          "--normal-border": "hsl(var(--border))",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
