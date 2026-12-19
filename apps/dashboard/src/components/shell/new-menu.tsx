"use client";

import { CalendarPlus, Plus, UserPlus } from "@phosphor-icons/react";
import Link from "next/link";
import { DropdownMenu } from "radix-ui";
import { cn } from "@/lib/utils";
import { MENU_ITEM, MENU_PANEL } from "./nav";

const ITEMS = [
  { href: "/calendar", label: "Appointment", hint: "Pick a time in Calendar", icon: CalendarPlus },
  { href: "/customers", label: "Customer", hint: "Add someone in Customers", icon: UserPlus },
];

const TRIGGER =
  "press inline-flex size-11 shrink-0 items-center justify-center gap-1.5 rounded-pill bg-primary text-sm font-bold " +
  "text-primary-on transition-quick hover:bg-primary-hover data-[state=open]:bg-primary-active xl:w-auto xl:pr-[18px] xl:pl-3.5";

export function NewMenu({ className }: { className?: string }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger aria-label="New" className={cn(TRIGGER, className)}>
        <Plus size={22} weight="bold" aria-hidden className="xl:size-5" />
        <span aria-hidden className="hidden xl:inline">New</span>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={8} className={cn(MENU_PANEL, "min-w-60")}>
          <DropdownMenu.Label className="px-3 pt-2.5 pb-2 text-xs text-meta">Create new</DropdownMenu.Label>
          {ITEMS.map((item) => (
            <DropdownMenu.Item key={item.href} asChild>
              <Link href={item.href} className={cn(MENU_ITEM, "py-1.5")}>
                <span aria-hidden className="flex size-8 items-center justify-center rounded-[10px] bg-accent-tint text-accent-ink">
                  <item.icon size={18} />
                </span>
                <span className="min-w-0">
                  <span className="block">{item.label}</span>
                  <span className="block text-xs font-medium text-meta">{item.hint}</span>
                </span>
              </Link>
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
