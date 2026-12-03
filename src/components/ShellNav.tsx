"use client";

import Link from "next/link";
import { ACCOUNT_SCOPED_PATHS } from "@/lib/investment-account-context";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import {
  BadgeCheck,
  BanknoteArrowDown,
  CalendarClock,
  CircleCheck,
  Briefcase,
  ChartColumn,
  History,
  Inbox,
  LayoutDashboard,
  LogOut,
  Megaphone,
  Menu,
  Newspaper,
  RefreshCw,
  ScrollText,
  Settings,
  TrendingUp,
  Upload,
  User,
  Users,
  Wallet,
  WalletCards,
  X,
  type LucideIcon,
} from "lucide-react";

import { LinkStatus } from "@/components/ui/link-status";
import { SubmitButton } from "@/components/SubmitButton";
import { cn } from "@/lib/utils";
import { signOut } from "@/actions/auth";

// Icons are named rather than passed as components so the link lists can
// live in server components. Every link must name one.
const icons = {
  overview: LayoutDashboard,
  profile: User,
  invest: TrendingUp,
  investments: Briefcase,
  accounts: WalletCards,
  newsletter: Newspaper,
  activations: CircleCheck,
  withdrawals: Wallet,
  deposits: BanknoteArrowDown,
  maturities: CalendarClock,
  applications: Inbox,
  partners: Users,
  imports: Upload,
  cycles: RefreshCw,
  adminInvestments: BadgeCheck,
  reports: ChartColumn,
  audit: ScrollText,
  jobs: History,
  announcements: Megaphone,
  settings: Settings,
} satisfies Record<string, LucideIcon>;

export type ShellLink = {
  href: string;
  label: string;
  status: string;
  icon: keyof typeof icons;
};

// Section navigation: a static sidebar on desktop, and a hamburger-driven
// drawer on mobile. The drawer traps no complexity: Escape closes it,
// focus returns to the toggle, background scroll locks, and the current
// page is marked with aria-current plus a visible highlight.
export function ShellNav({
  links,
  label,
}: {
  links: ShellLink[];
  label: string;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const location = `${pathname}?${searchParams.toString()}`;
  const [open, setOpen] = useState(false);
  const [lastPath, setLastPath] = useState(location);
  if (lastPath !== location) {
    // A completed navigation (link tap, back/forward) dismisses the drawer.
    setLastPath(location);
    setOpen(false);
  }
  const toggleRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const wasOpen = useRef(false);
  const navId = useId();
  const current =
    links.find((link) => {
      const [path, query] = link.href.split("?");
      return query && pathname === path && [...new URLSearchParams(query)].every(([key, value]) => {
        const actual = searchParams.get(key);
        // The server defaults unknown or absent maturity tabs to withdrawals.
        const selected = path === "/admin/maturities" && key === "tab"
          ? (actual === "history" || actual === "reinvestments" ? actual : "withdrawals")
          : actual;
        return selected === value;
      });
    }) ??
    links.find((link) => pathname === link.href) ??
    links.filter((link) => !link.href.includes("?"))
      .sort((a, b) => b.href.length - a.href.length)
      .find((link) => pathname.startsWith(`${link.href}/`));

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [open ]);

  useEffect(() => {
    if (wasOpen.current && !open) toggleRef.current?.focus();
    wasOpen.current = open;
  }, [open ]);

  return (
    <>
      <div className="shell-bar">
        <button
          ref={toggleRef}
          type="button"
          className="nav-toggle"
          aria-expanded={open}
          aria-controls={navId}
          aria-label={open ? "Close navigation" : "Open navigation"}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </button>
        <span className="shell-bar-current">
          {current?.label ?? label}
        </span>
      </div>
      {open && (
        <button
          type="button"
          className="nav-scrim"
          aria-label="Close navigation"
          onClick={() => setOpen(false)}
        />
      )}
      <nav
        ref={panelRef}
        id={navId}
        tabIndex={-1}
        aria-label={label}
        className={cn("side-nav", open && "open")}
      >
        <button
          type="button"
          className="nav-toggle nav-close"
          aria-label="Close navigation"
          onClick={() => setOpen(false)}
        >
          <X aria-hidden="true" />
        </button>
        {links.map((link) => {
          const Icon = icons[link.icon];
          const active = current?.href === link.href;
          return (
            <Link
              href={searchParams.has("account") && ACCOUNT_SCOPED_PATHS.includes(link.href) ? `${link.href}?account=${encodeURIComponent(searchParams.get("account")!)}` : link.href}
              key={link.href}
              aria-current={active ? "page" : undefined}
              // Leave the drawer open during navigation so the LinkStatus
              // spinner stays visible until the destination commits; the
              // lastPath check above closes it on pathname change.
              // Same-page taps navigate nowhere, so close those immediately.
              onClick={() => {
                if (active) setOpen(false);
              }}
            >
              <Icon className="nav-icon" aria-hidden="true" />
              {link.label} <LinkStatus label={link.status} />
            </Link>
          );
        })}
        <form action={signOut} className="nav-signout">
          <SubmitButton pendingLabel="Signing out…">
            <LogOut className="nav-icon" aria-hidden="true" />
            Sign out
          </SubmitButton>
        </form>
      </nav>
    </>
  );
}
