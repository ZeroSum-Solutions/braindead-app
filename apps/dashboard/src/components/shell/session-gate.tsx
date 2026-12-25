"use client";

import { HourglassMedium, SignOut, WarningCircle, type Icon } from "@phosphor-icons/react";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { LINK_CLS } from "@/components/account/shared";
import { Button, buttonVariants } from "@/components/ui/button";
import { ErrorNote, LoadingRows } from "@/components/ui/states";
import { useApiRuntime } from "@/lib/api/react";
import { noteReason, OTHER_SIGN_IN, SIGN_UP_USER_HEADER } from "@/lib/opened-for";
import { signInHref } from "@/lib/safe-next";
import { requestSignOut, useSession, type SignedOutReason } from "@/lib/session";
import { cn } from "@/lib/utils";

const COPY: Record<Exclude<SignedOutReason, "no_workspace">, { title: string; body: string; action: string }> = {
  signed_out: { title: "You are signed out", body: "Nothing from your session is kept on this device.", action: "Sign in" },
  expired: {
    title: "Your session ended", body: "For your security, nothing from the last session is kept on this device.", action: "Sign in again",
  },
  no_access: {
    title: "This account has no access",
    body: "You are signed in, but not as a member of this business. Ask an owner to invite this email, or sign in with another one.",
    action: "Sign in with another email",
  },
};

const GateScreen = ({ id, testId, title, icon: Mark = SignOut, children }: {
  id: string; testId: string; title: string; icon?: Icon; children: ReactNode;
}) => (
  <section aria-labelledby={id} data-testid={testId} className="mx-auto max-w-md py-12 text-center">
    <span aria-hidden className="mx-auto mb-4 flex size-12 items-center justify-center rounded-pill bg-inset text-muted">
      <Mark size={24} />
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
  if (session.status === "switched") return <SwitchedTab {...session} />;
  if (session.reason === "no_workspace") return <StartBusiness userId={session.userId} />;
  const copy = COPY[session.reason];
  const href = mode === "live" ? signInHref(pathname ?? "/", typeof window === "undefined" ? "" : window.location.search) : "/";
  return (
    <GateScreen id="signed-out-title" testId="signed-out" title={copy.title}>
      <p className="mt-2 text-sm text-muted">{copy.body}</p>
      <a href={href} className={cn(buttonVariants(), "mt-6")}>{copy.action}</a>
    </GateScreen>
  );
}

/** The link loads the page anew, so nothing of the earlier session is left, not even an address with its record IDs. */
export const SwitchedTab = ({ businessName, email }: { businessName?: string; email?: string }) => (
  <GateScreen id="switched-title" testId="switched" title="This tab has stopped">
    <p role="alert" className="mt-2 text-sm wrap-anywhere text-muted">
      {`Another tab signed in${businessName ? ` to ${businessName}` : ""}${email ? ` as ${email}` : ""}. Nothing from the earlier session is kept here.`}
    </p>
    <p className="mt-2 text-sm text-muted">If you had just saved something here, sign in as before and check that it went through.</p>
    <a href="/" className={cn(buttonVariants(), "mt-6")}>Continue with the new sign-in</a>
  </GateScreen>
);

const waitWords = (seconds: number) => seconds <= 5400 ? `${Math.max(1, Math.ceil(seconds / 60))} minute${seconds <= 60 ? "" : "s"}`
  : `about ${Math.ceil(seconds / 3600)} hours`;
/** Asks the server to finish signing up; a string is what to tell the person, null means the browser is leaving this page. */
export async function finishSignUp(
  userId: string, to: Pick<Location, "replace" | "reload"> = window.location, fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const res = await fetchImpl("/api/sign-up/finish", {
      method: "POST", credentials: "same-origin", cache: "no-store", headers: { [SIGN_UP_USER_HEADER]: userId },
    });
    // Reloading here would start the other person's business in this tab.
    if (res.status === 412) { noteReason(OTHER_SIGN_IN); return null; }
    // This page is replaced, so that going back never shows it again.
    if (res.ok) {
      if (((await res.json()) as { setUp?: unknown }).setUp === false) to.reload(); else to.replace("/setup");
      return null;
    }
    if (res.status === 409) { to.replace("/sign-up?error=email_in_use"); return null; }
    // The session ended, or sign-up was switched off: loading the page again shows which.
    if (res.status === 401 || res.status === 404) { to.reload(); return null; }
    return res.status === 429
      ? `Too many tries for now. Nothing is lost: try again in ${waitWords(Number(res.headers.get("retry-after")) || 3600)}.`
      : "Nothing is lost: try again in a moment.";
  } catch { return "You look offline. Check your connection and try again."; }
}

/** The link worked and there is no business yet (SU-11): ask for it at once, and offer another try when that fails. */
function StartBusiness({ userId }: { userId: string }) {
  const [[problem, setProblem], [pending, setPending], asked] = [useState<string | null>(null), useState(true), useRef(false)];
  const changeEmail = async () => {
    setPending(true);
    if (await requestSignOut()) { window.location.replace("/sign-up"); return; }
    setProblem("Sign-out did not finish. Try again.");
    setPending(false);
  };
  const run = useCallback(async () => {
    setPending(true);
    const failed = await finishSignUp(userId);
    if (failed) { setProblem(failed); setPending(false); }
  }, [userId]);
  useEffect(() => { if (!asked.current) { asked.current = true; void run(); } }, [run]);
  if (problem === null) return (
    <GateScreen id="start-title" testId="start-business" title="Starting your business" icon={HourglassMedium}>
      <p role="status" className="mt-2 text-sm text-muted">Your email address is confirmed. This takes a few seconds.</p>
    </GateScreen>
  );
  return (
    <GateScreen id="start-title" testId="start-business" title="Your business is not ready yet" icon={HourglassMedium}>
      <p className="mt-2 text-sm text-muted">Your email address is confirmed, but we could not finish starting your business.</p>
      {pending ? null : <p role="alert" className="mt-4 rounded-md bg-danger-tint p-3 text-left text-sm text-fg-2">{problem}</p>}
      <Button type="button" className="mt-6 aria-disabled:cursor-progress aria-disabled:opacity-50"
        aria-disabled={pending} aria-busy={pending} onClick={() => !pending && void run()}>
        {pending ? "Finishing…" : "Finish signing up"}
      </Button>
      <p className="mt-2"><button type="button" disabled={pending} className={LINK_CLS} onClick={changeEmail}>Use a different email</button></p>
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
