import Link from "next/link";

export type ProfileTab = "channels" | "timeline";

const TABS: { tab: ProfileTab; label: string }[] = [
  { tab: "channels", label: "Channels" },
  { tab: "timeline", label: "Timeline" },
];

// Channels / Timeline on a person's profile. Plain links rather than a client
// tab widget: the tab is in the URL (`?tab=timeline`), so each one is a page the
// server renders, a reload keeps it and a link can point straight at it.
export function ProfileTabs({ handle, current }: { handle: string; current: ProfileTab }) {
  return (
    <nav aria-label="Profile" className="flex gap-6 border-b">
      {TABS.map(({ tab, label }) => {
        const active = tab === current;
        return (
          <Link
            key={tab}
            href={tab === "channels" ? `/${handle}` : `/${handle}?tab=${tab}`}
            aria-current={active ? "page" : undefined}
            scroll={false}
            className={`focus-ring -mb-px flex min-h-10 coarse:min-h-11 items-center border-b-2 text-sm font-medium transition-colors duration-ui ease-out ${
              active
                ? "border-foreground text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {label}
          </Link>
        );
      })}
    </nav>
  );
}
