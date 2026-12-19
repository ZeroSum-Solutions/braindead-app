"use client";

import { createElement, type ComponentProps } from "react";
import { cn } from "@/lib/utils";

const slot = <T extends "section" | "div" | "h2" | "p">(tag: T, base: string) =>
  ({ className, ...props }: ComponentProps<T>) => createElement(tag, { ...props, className: cn(base, className) });

export const Card = slot("section", "card card-live p-4 lg:px-6 lg:py-5");
export const CardHeader = slot("div", "mb-4 flex items-start justify-between gap-3");
export const CardTitle = slot("h2", "text-lg leading-6 font-bold tracking-[-0.015em] text-fg");
export const CardDescription = slot("p", "text-sm text-muted");

export const Tray = slot("section", "tray flex min-w-0 flex-col");
export const TrayHeader = slot("div", "flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 pt-2 pb-2.5 lg:px-4");
export const TrayTitle = slot("h2", "text-base leading-6 font-bold tracking-[-0.015em] text-fg");
export const TrayBody = slot("div", "grid min-w-0 grid-cols-1 gap-1.5 lg:gap-2");
