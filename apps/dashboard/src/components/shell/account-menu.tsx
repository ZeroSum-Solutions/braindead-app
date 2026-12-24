"use client";

import { CaretDown, ClockCounterClockwise, CreditCard, DownloadSimple, GearSix, LinkSimple, ListChecks, SignOut } from "@phosphor-icons/react";
import Link from "next/link";
import { DropdownMenu } from "radix-ui";
import { Avatar } from "@/components/ui/avatar";
import { EXPORT_DATA, type Identity, MANAGE_BUSINESS, useCan, useIdentity, useSession } from "@/lib/session";
import { cn } from "@/lib/utils";
import { MENU_ITEM, MENU_PANEL } from "./nav";

export const ROLE_LABEL: Record<Identity["role"], string> = { owner: "Owner", staff: "Staff" };

export function accountLabel(identity: Identity): string {
  const role = ROLE_LABEL[identity.role];
  return `${identity.email ? `${identity.email}, ${role}` : role}${identity.businessName ? ` · ${identity.businessName}` : ""}`;
}

const ITEMS = [
  { href: "/account/settings", label: "Settings", icon: GearSix, show: "all" },
  { href: "/account/connections", label: "Connections", icon: LinkSimple, show: "all" },
  { href: "/account/plan", label: "Plan", icon: CreditCard, show: "all" },
  { href: "/account/activity", label: "Activity", icon: ClockCounterClockwise, show: "log" },
  { href: "/account/export", label: "Export your data", icon: DownloadSimple, show: "export" },
  { href: "/setup", label: "Setup", icon: ListChecks, show: "setup" },
] as const;

export function AccountMenu({ variant }: { variant: "header" | "topbar" }) {
  const [{ session, signOut }, identity] = [useSession(), useIdentity()];
  const can = { all: true, log: useCan("reports"), setup: useCan(MANAGE_BUSINESS), export: useCan(EXPORT_DATA) };
  if (session.status === "switched") return null; // Someone else's session: not for this tab to end.
  const triggerCls = "flex min-h-11 min-w-11 items-center justify-center gap-2.5 rounded-pill p-1 text-left " +
    "transition-quick hover:bg-tray data-[state=open]:bg-tray";
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className={cn(triggerCls, variant === "header" && "xl:pr-3")}>
        <span className="sr-only">Account menu</span><Avatar name={identity?.email} size="sm" />
        {variant === "header" && identity ? (
          <>
            <span className="hidden min-w-0 leading-tight xl:block">
              {identity.email ? <span className="block max-w-48 truncate text-sm font-bold text-fg">{identity.email}</span> : null}
              <span className="block truncate text-xs text-meta">{ROLE_LABEL[identity.role]}</span>
            </span>
            <CaretDown size={16} aria-hidden className="hidden text-meta xl:block" />
          </>
        ) : null}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" side="bottom" sideOffset={8} collisionPadding={8} className={cn(MENU_PANEL, "min-w-56")}>
          {identity ? (
            <DropdownMenu.Label className="max-w-72 px-3 pt-2.5 pb-2 text-xs [overflow-wrap:anywhere] text-meta">
              {accountLabel(identity)}
            </DropdownMenu.Label>
          ) : null}
          {ITEMS.filter((item) => can[item.show]).map((item) => (
            <DropdownMenu.Item key={item.href} asChild>
              <Link href={item.href} className={MENU_ITEM}><item.icon size={20} aria-hidden className="text-muted" />{item.label}</Link>
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator className="my-1 h-px bg-border-soft" />
          <DropdownMenu.Item onSelect={() => signOut("signed_out")} className={cn(MENU_ITEM, "cursor-default")}>
            <SignOut size={20} aria-hidden className="text-muted" />Sign out
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
