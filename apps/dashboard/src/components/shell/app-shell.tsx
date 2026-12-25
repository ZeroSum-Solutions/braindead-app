"use client";

import { motion, MotionConfig } from "motion/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { useApiRuntime } from "@/lib/api/react";
import { useLayoutTransition, useReducedMotionLive } from "@/lib/motion";
import { PRODUCT_NAME } from "@/lib/product";
import { useInboxCount } from "@/lib/queries";
import { type Identity, useIdentity, useSession } from "@/lib/session";
import { cn } from "@/lib/utils";
import { AccountMenu } from "./account-menu";
import { isActive, NAV_ITEMS } from "./nav";
import { NewMenu } from "./new-menu";
import { SessionGate } from "./session-gate";

export function brandMark(name: string): string {
  const words = name.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "ZS";
}

export function Brand({ identity, compact = false }: { identity: Identity | null; compact?: boolean }) {
  const name = identity?.businessName || PRODUCT_NAME;
  const markCls =
    "flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-ink text-xs font-extrabold " +
    "tracking-[-0.02em] text-ink-on";
  return (
    <Link href="/" className="flex min-h-11 min-w-0 items-center gap-2.5 rounded-md">
      <span aria-hidden className={markCls}>{brandMark(name)}</span>
      {/* `relative` keeps the hidden words inside, so a long name does not widen the page. */}
      <span className={cn("relative min-w-0 truncate text-base font-bold tracking-[-0.01em] text-fg", compact && "max-xl:sr-only")}>
        {name}<span className="sr-only">, home</span>
      </span>
    </Link>
  );
}

const BADGE_CLS =
  "tabular min-w-[18px] rounded-pill bg-white px-[5px] text-center text-[11px] leading-[18px] font-extrabold text-[#141418]";
const NAV_STYLES = {
  desktop: {
    layoutId: "nav-active", iconSize: 19, badge: "ml-0.5", list: "flex gap-0.5",
    nav: "hidden rounded-pill bg-nav p-[5px] shadow-[0_8px_22px_-12px_rgba(20,20,24,.5)] ring-1 ring-border/40 lg:block",
    link: "press relative flex min-h-11 items-center gap-2 rounded-pill pr-4 pl-3.5 text-sm font-bold whitespace-nowrap transition-quick",
  },
  mobile: {
    layoutId: "tab-active", iconSize: 21, badge: "absolute top-1 left-[calc(50%+6px)]", list: "grid grid-cols-6 gap-0.5",
    nav: "fixed inset-x-4 bottom-[calc(16px+env(safe-area-inset-bottom))] z-30 rounded-pill bg-nav p-1.5 " +
      "shadow-raised ring-1 ring-border/40 lg:hidden",
    link: "press relative flex min-h-[52px] flex-col items-center justify-center gap-[3px] rounded-pill " +
      "text-[10.5px] font-semibold tracking-[-0.01em] whitespace-nowrap transition-quick",
  },
} as const;

function NavBar({ kind, pathname, waiting, transition }: {
  kind: keyof typeof NAV_STYLES; pathname: string; waiting: number; transition: ReturnType<typeof useLayoutTransition>;
}) {
  const s = NAV_STYLES[kind];
  return (
    <nav aria-label="Main" className={s.nav}>
      <ul className={s.list}>
        {NAV_ITEMS.map((item) => {
          const active = isActive(pathname, item.href);
          return (
            <li key={item.href} className="relative">
              {active ? <motion.span layoutId={s.layoutId} transition={transition} aria-hidden
                className="absolute inset-0 rounded-pill bg-nav-lit" /> : null}
              <Link href={item.href} aria-current={active ? "page" : undefined} style={{ outlineColor: "var(--nav-focus)" }}
                className={cn(s.link, active ? "text-accent-on" : "text-nav-fg hover:text-nav-fg-strong")}>
                <item.icon size={s.iconSize} weight={active ? "fill" : "regular"} aria-hidden />{item.label}
                {item.href === "/inbox" && waiting > 0 ? (
                  <span className={cn(BADGE_CLS, s.badge)} aria-label={`${waiting} need attention`}>{waiting}</span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

const SKIP_CLS = "sr-only z-[70] rounded-pill bg-surface font-bold focus:not-sr-only focus:fixed focus:top-2 " +
  "focus:left-2 focus:inline-flex focus:min-h-11 focus:items-center focus:px-4";

export function AppShell({ children }: { children: ReactNode }) {
  const [pathname, reduceMotion, layoutTransition] = [usePathname(), useReducedMotionLive(), useLayoutTransition()];
  const [waiting, { mode }, identity] = [useInboxCount(), useApiRuntime(), useIdentity()];
  const { session } = useSession();
  if (pathname === "/sign-in" || pathname === "/sign-up") {
    const gated = session.status === "switched" || (session.status === "signed_out" && session.reason === "no_workspace");
    return (
      <main id="main" className="mx-auto min-h-dvh w-full max-w-content px-4 pt-3 sm:px-6 lg:px-10 lg:pt-6">
        <div className="pb-4"><Brand identity={null} /></div>
        {gated ? <SessionGate>{children}</SessionGate> : children}
      </main>
    );
  }
  return (
    <MotionConfig reducedMotion={reduceMotion ? "always" : "never"}>
      <div className="relative mx-auto flex min-h-dvh w-full max-w-content flex-col px-4 sm:px-6 lg:px-10">
        <a href="#main" className={SKIP_CLS}>Skip to content</a>
        <header className="flex h-[var(--topbar-height)] items-center justify-between gap-3
          lg:grid lg:h-[88px] lg:grid-cols-[1fr_auto_1fr]">
          <div className="min-w-0 lg:hidden"><Brand identity={identity} /></div>
          <div className="hidden min-w-0 lg:block"><Brand identity={identity} compact /></div>
          <NavBar kind="desktop" pathname={pathname} waiting={waiting} transition={layoutTransition} />
          <div className="flex items-center gap-2 lg:justify-self-end">
            <NewMenu />
            <div className="lg:hidden"><AccountMenu variant="topbar" /></div>
            <div className="hidden lg:block"><AccountMenu variant="header" /></div>
          </div>
        </header>
        <main id="main" className="w-full flex-1 pt-3 pb-8 lg:pt-6 lg:pb-12"><SessionGate>{children}</SessionGate></main>
        <footer className="pb-[calc(var(--tabbar-height)+env(safe-area-inset-bottom)+24px)] text-center lg:pb-10">
          {mode === "demo" ? <p className="text-caption text-meta" data-testid="demo-note">Demo data. Changes reset on reload.</p> : null}
        </footer>
        <NavBar kind="mobile" pathname={pathname} waiting={waiting} transition={layoutTransition} />
      </div>
    </MotionConfig>
  );
}
