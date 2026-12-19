"use client";

import { X } from "@phosphor-icons/react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useRef, type ComponentProps, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { SheetToasts } from "./toast";

export const { Root: Dialog, Trigger: DialogTrigger, Close: DialogClose } = DialogPrimitive;

const PANEL =
  "fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] flex-col rounded-t-tray bg-surface shadow-raised ring-1 ring-inset ring-border " +
  "pb-safe data-[state=open]:animate-enter sm:inset-x-auto sm:bottom-auto sm:top-1/2 sm:left-1/2 sm:w-[min(560px,calc(100vw-48px))] " +
  "sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-tray";

type ContentProps = ComponentProps<typeof DialogPrimitive.Content> & { title: string; description?: ReactNode; footer?: ReactNode };

/** Bottom sheet on phones, centered panel from 640px up; restores focus since sheets open from state. */
export function DialogContent({
  className, children, title, description, footer, onOpenAutoFocus, onCloseAutoFocus, onEscapeKeyDown, ...props
}: ContentProps) {
  const opener = useRef<HTMLElement | null>(null);
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-overlay backdrop-blur-xs data-[state=open]:animate-enter" />
      <DialogPrimitive.Content
        className={cn(PANEL, className)}
        {...(description ? {} : { "aria-describedby": undefined })}
        {...props}
        onOpenAutoFocus={(event) => {
          const active = document.activeElement;
          opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
          onOpenAutoFocus?.(event);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          const target = opener.current;
          opener.current = null;
          if (event.defaultPrevented || !target?.isConnected) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
        onEscapeKeyDown={(event) => {
          // Escape on a toast in the sheet dismisses the toast, not the sheet.
          if (event.target instanceof Element && event.target.closest("[data-testid=toast]")) event.preventDefault();
          else onEscapeKeyDown?.(event);
        }}
      >
        <div className="flex items-start justify-between gap-4 border-b border-border-soft px-4 pt-4 pb-3 sm:px-6">
          <div>
            <DialogPrimitive.Title className="text-xl font-extrabold tracking-[-0.02em] text-fg">{title}</DialogPrimitive.Title>
            {description ? (
              <DialogPrimitive.Description className="mt-0.5 text-sm text-muted">{description}</DialogPrimitive.Description>
            ) : null}
          </div>
          <DialogPrimitive.Close aria-label="Close"
            className="focus-inset -mr-2 -mt-1 inline-flex size-11 items-center justify-center rounded-pill text-muted transition-quick
              hover:bg-inset hover:text-fg">
            <X size={20} aria-hidden />
          </DialogPrimitive.Close>
        </div>
        <div data-slot="dialog-body"
          className={cn("min-w-0 overflow-x-hidden overflow-y-auto px-4 py-4 sm:px-6", footer ? null : "sm:pb-6")}>
          {children}
        </div>
        <SheetToasts />
        {footer ? <div data-slot="dialog-footer" className="border-t border-border-soft px-4 py-3 sm:px-6 sm:pb-5">{footer}</div> : null}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}
