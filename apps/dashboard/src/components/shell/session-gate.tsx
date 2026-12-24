"use client";

import { SignOut, WarningCircle } from "@phosphor-icons/react";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { useApiRuntime } from "@/lib/api/react";
import { signInHref } from "@/lib/safe-next";
import { useSession, type SignedOutReason } from "@/lib/session";
import { cn } from "@/lib/utils";

const COPY: Record<SignedOutReason, { title: string; body: string; action: string }> = {
  signed_out: { title: "You are signed out", body: "Nothing from your session is kept on this device.", action: "Sign in" },
  expired: {
    title: "Your session ended", body: "For your security, nothing from the last session is kept on this device.", action: "Sign in again",
  },
  no_access: {
    title: "This account has no access",
    body: "You are signed in, but not as a member of this business. Ask an owner to invite this email, or sign in with another one.",
    action: "Sign in with another email",
  },
  other_company: {
    title: "Another company is signed in",
    body: "You signed in to another company in another tab, so this tab stopped. Reload it to go on with the company that is signed in now. " +
      "If you had started a setup here, sign in to that company again and open Setup to see if it went through.",
    action: "Reload the page",
  },
};

const GateScreen = ({ id, testId, title, children }: { id: string; testId: string; title: string; children: ReactNode }) => (
  <section aria-labelledby={id} data-testid={testId} className="mx-auto max-w-md py-12 text-center">
    <span aria-hidden className="mx-auto mb-4 flex size-12 items-center justify-center rounded-pill bg-inset text-muted">
      <SignOut size={24} />
    </span>
    <h1 id={id} className="text-2xl leading-tight font-extrabold tracking-display">{title}</h1>{children}
  </section>
);

/** Pages render only for a known tenant; otherwise a real signed-out or loading state. */
export function SessionGate({ children }: { children: ReactNode }) {
  const [{ session, retry }, { mode }, pathname] = [useSession(), useApiRuntime(), usePathname()];
  if (session.status === "signed_in") return <>{children}</>;
  if (session.status === "loading") return <LoadingRows rows={4} label="Checking your session" />;
  if (session.status === "unavailable") {
    return session.misconfigured ? (
      <ErrorNote error={null}
        message="Sign-in is not set up on this server yet. Ask whoever runs it to set the Supabase URL and anon key." />
    ) : <ErrorNote error={null} message="We could not check who is signed in. Try again in a moment." retry={retry} />;
  }
  if (session.status === "signing_out") return <SigningOut failed={session.failed} />;
  const copy = COPY[session.reason];
  const href = session.reason === "other_company" ? pathname : mode === "live" ? signInHref(pathname ?? "/", window.location.search) : "/";
  return (
    <GateScreen id="signed-out-title" testId="signed-out" title={copy.title}>
      <p className="mt-2 text-sm text-muted">{copy.body}</p>
      <a href={href} className={cn(buttonVariants(), "mt-6")}>{copy.action}</a>
    </GateScreen>
  );
}

function SigningOut({ failed }: { failed: boolean }) {
  const [{ signOut }, pending] = [useSession(), !failed];
  return (
    <GateScreen id="signing-out-title" testId="signing-out" title="Signing out">
      {failed ? (
        <p role="alert" className="mt-4 flex items-start gap-3 rounded-md bg-danger-tint p-4 text-left text-sm text-fg-2">
          <WarningCircle size={20} aria-hidden className="mt-px shrink-0 text-danger" />
          <span>Sign-out did not finish. Try again.</span>
        </p>
      ) : <p role="status" className="mt-2 text-sm text-muted">Ending your session…</p>}
      {/* aria-disabled keeps focus on the button while the retry runs. */}
      <Button type="button" className="mt-6 aria-disabled:cursor-progress aria-disabled:opacity-50"
        aria-disabled={pending} aria-busy={pending} onClick={() => !pending && signOut("signed_out")}>
        {pending ? "Signing out…" : "Try again"}
      </Button>
    </GateScreen>
  );
}
