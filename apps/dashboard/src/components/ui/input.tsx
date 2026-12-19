import { createElement, type ComponentProps } from "react";
import { cn } from "@/lib/utils";

const FIELD = "rounded-md bg-well px-3 text-base text-fg shadow-field transition-quick " +
  "focus:shadow-[inset_0_0_0_1px_var(--accent)] lg:text-sm";
const INVALID = "aria-invalid:shadow-[inset_0_0_0_1px_var(--danger)]";
const field = <T extends "input" | "textarea" | "select" | "label">(tag: T, base: string) =>
  ({ className, ...props }: ComponentProps<T>) => createElement(tag, { ...props, className: cn(base, className) });

export const Input = field("input", `min-h-11 w-full ${FIELD} placeholder:text-meta ${INVALID} disabled:opacity-50`);
export const Textarea = field("textarea", `min-h-24 w-full py-2.5 ${FIELD} placeholder:text-meta ${INVALID}`);
export const Label = field("label", "mb-1.5 block text-sm font-semibold text-fg-2");
export const Select = field("select", `min-h-11 ${FIELD}`);
