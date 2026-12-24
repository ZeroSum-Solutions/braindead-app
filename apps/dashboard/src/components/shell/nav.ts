import { Browser, CalendarBlank, ChatsCircle, House, Robot, UsersThree, type Icon } from "@phosphor-icons/react";

export interface NavItem { href: string; label: string; icon: Icon }

export const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Home", icon: House },
  { href: "/inbox", label: "Inbox", icon: ChatsCircle },
  { href: "/calendar", label: "Calendar", icon: CalendarBlank },
  { href: "/customers", label: "Customers", icon: UsersThree },
  { href: "/site", label: "Site", icon: Browser },
  { href: "/agents", label: "Agents", icon: Robot },
];

export const isActive = (pathname: string, href: string) =>
  href === "/" ? pathname === "/" : pathname === href || pathname.startsWith(`${href}/`);

/** On a low screen, such as a phone on its side, the panel scrolls instead of running off the bottom. */
export const MENU_PANEL = "z-50 max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto rounded-[18px] bg-surface p-1.5 shadow-raised ring-1 ring-border data-[state=open]:animate-enter";
export const MENU_ITEM = "flex min-h-11 items-center gap-3 rounded-md px-3 text-sm font-semibold text-fg data-[highlighted]:bg-tray";
