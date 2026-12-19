"use client";

import { LayoutGroup, motion } from "motion/react";
import Link from "next/link";
import { useId } from "react";
import { useLayoutTransition } from "@/lib/motion";
import { cn, revealOnFocus } from "@/lib/utils";

const MARK_BASE = "absolute rounded-pill";
const TRACK = "inline-flex max-w-full overflow-x-auto rounded-pill bg-segment-track p-1 ring-1 ring-segment-edge ring-inset";
const TAB = "relative min-h-11 shrink-0 rounded-pill px-4 text-sm font-bold whitespace-nowrap " +
  "transition-quick focus-visible:-outline-offset-2";
const PILL = "inset-0 bg-control-on shadow-card ring-1 ring-segment-ring ring-inset";

/** A pressed-button group with a sliding pill indicator. */
export function Segmented<T extends string>({ label, value, options, onChange, className }: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  const id = useId();
  const transition = useLayoutTransition();
  return (
    <LayoutGroup id={id}>
      <div role="group" aria-label={label} className={cn(TRACK, className)}>
        {options.map((opt) => {
          const active = value === opt.value;
          return (
            <button key={opt.value} type="button" aria-pressed={active} onClick={() => onChange(opt.value)} onFocus={revealOnFocus}
              className={cn(TAB, active ? "text-fg" : "text-muted hover:text-fg")}>
              {active ? <motion.span layoutId="pill" transition={transition} aria-hidden className={cn(MARK_BASE, PILL)} /> : null}
              <span className="relative">{opt.label}</span>
            </button>
          );
        })}
      </div>
    </LayoutGroup>
  );
}

/** Link tabs for views of one page, with a sliding underline indicator. */
export function ViewTabs({ label, current, tabs, className }: {
  label: string;
  current: string;
  tabs: readonly { id: string; label: string; href: string }[];
  className?: string;
}) {
  const id = useId();
  const transition = useLayoutTransition();
  return (
    <LayoutGroup id={id}>
      <nav aria-label={label} className={cn("flex gap-1 border-b border-border", className)}>
        {tabs.map((tab) => {
          const active = current === tab.id;
          return (
            <Link key={tab.id} href={tab.href} aria-current={active ? "page" : undefined}
              className={cn(
                "relative inline-flex min-h-11 items-center px-3 text-sm font-bold transition-quick",
                active ? "text-fg" : "text-muted hover:text-fg",
              )}>
              {tab.label}
              {active ? (
                <motion.span layoutId="underline" transition={transition} aria-hidden
                  className={cn(MARK_BASE, "inset-x-0 -bottom-px h-0.5 bg-accent")} />
              ) : null}
            </Link>
          );
        })}
      </nav>
    </LayoutGroup>
  );
}
