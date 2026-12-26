"use client";

import { EnvelopeSimple, LockKey } from "@phosphor-icons/react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { LINK_CLS } from "@/components/account/shared";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { useApiRuntime } from "@/lib/api/react";
import { cn } from "@/lib/utils";

export const SIGN_IN_TITLE = "Sign in", SIGN_UP_TITLE = "Sign up";

type Problem = { kind: "invalid" | "limited" | "unset" | "offline" | "failed" | "link" | "taken" | "closed"; waitMinutes?: number };
const STATUS_KIND: Record<number, Problem["kind"]> = { 400: "invalid", 429: "limited", 503: "unset" };
const MESSAGES: Record<Problem["kind"], (problem: Problem) => string> = {
  invalid: () => "Enter your email address, like name@example.com.",
  limited: (p) => `Too many requests. Wait ${p.waitMinutes ?? 15} minute${p.waitMinutes === 1 ? "" : "s"}, then try again.`,
  unset: () => "Sign-in is not set up on this server yet. Ask whoever runs it to set the Supabase URL and anon key.",
  offline: () => "You look offline. Check your connection and try again.",
  failed: () => "We could not send your link. Try again in a moment.",
  link: () => "That sign-in link has expired or was already used. Ask for a new one below.",
  taken: () => "This email address already belongs to another business here. Ask that business about it, or sign up with a different one.",
  closed: () => "Sign-up is closed right now.",
};
/** What `?error=` on the page's address means; anything else shows nothing. */
const LINK_PROBLEMS: Record<string, Problem["kind"]> = { link: "link", email_in_use: "taken" };
export const problemFromAddress = (search: string): Problem | null => {
  const code = new URLSearchParams(search).get("error") ?? "";
  return Object.hasOwn(LINK_PROBLEMS, code) ? { kind: LINK_PROBLEMS[code]! } : null;
};
export const problemText = (problem: Problem) => MESSAGES[problem.kind](problem);

type Flow = "sign-in" | "sign-up";
/** Asks the server to email a link; null means that it did. */
export async function askForLink(
  flow: Flow, email: string, next: string | undefined, fetchImpl: typeof fetch = fetch,
): Promise<Problem | null> {
  try {
    const res = await fetchImpl(`/api/${flow}`, {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, next }),
    });
    if (res.status === 204) return null;
    if (res.status === 404 && flow === "sign-up") return { kind: "closed" };
    const kind = STATUS_KIND[res.status] ?? "failed";
    return kind !== "limited" ? { kind }
      : { kind, waitMinutes: Math.max(1, Math.ceil(Number(res.headers.get("retry-after") ?? 900) / 60)) };
  } catch { return { kind: "offline" }; }
}
interface FlowCopy { title: string; intro: string; action: string; sent: (address: ReactNode) => ReactNode }
const flowCopy = (flow: Flow, signUp: boolean): FlowCopy => flow === "sign-up" ? {
  title: SIGN_UP_TITLE, action: "Email me a sign-up link",
  intro: "Enter your email address. We will email you a link that opens your new business here. You need no card and no password.",
  sent: (address) => <>We sent a link to {address}. Open it on any device to start. It works once and expires within the hour.</>,
} : {
  title: SIGN_IN_TITLE, action: "Email me a sign-in link",
  intro: signUp ? "Enter your email address. We will email you a link that signs you in."
    : "Enter the email address your invitation went to. We will email you a link that signs you in.",
  sent: (address) => <>
    If {address} belongs to someone {signUp ? "with an account" : "on the team"}, a sign-in link is on its way.{" "}
    Open it on any device to sign in. It works once and expires within the hour.
  </>,
};

const TITLE_CLS = "text-2xl leading-tight font-extrabold tracking-display";

/** One email field that sends one link: to sign in, or to sign up when the server has that on (sign-up.md SU-11). */
export function SignInView({ flow = "sign-in", signUp = false }: { flow?: Flow; signUp?: boolean }) {
  const { mode } = useApiRuntime(), copy = flowCopy(flow, signUp);
  const [[email, setEmail], [pending, setPending]] = [useState(""), useState(false)];
  const [[sentTo, setSentTo], [problem, setProblem]] = [useState<string | null>(null), useState<Problem | null>(null)];
  useEffect(() => setProblem(problemFromAddress(window.location.search)), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const address = email.trim();
    if (!address || pending) return;
    setPending(true); setProblem(null);
    const failed = await askForLink(flow, address, new URLSearchParams(window.location.search).get("next") ?? undefined);
    if (failed) setProblem(failed); else setSentTo(address);
    setPending(false);
  };

  return (
    <section aria-labelledby="sign-in-title" className="mx-auto w-full max-w-sm py-12">
      <span aria-hidden className="mb-4 flex size-12 items-center justify-center rounded-pill bg-inset text-muted">
        {sentTo ? <EnvelopeSimple size={24} /> : <LockKey size={24} />}
      </span>
      {mode === "demo" ? (
        <>
          <h1 id="sign-in-title" className={TITLE_CLS}>{copy.title}</h1>
          <p className="mt-2 text-sm text-muted">This is the demo with sample data. It needs no {flow}.</p>
          <a href="/" className={cn(buttonVariants(), "mt-6")}>Open the demo</a>
        </>
      ) : sentTo ? (
        <>
          <h1 id="sign-in-title" className={TITLE_CLS}>Check your email</h1>
          <p role="status" className="mt-2 text-sm text-muted">
            {copy.sent(<span className="font-medium text-fg">{sentTo}</span>)}
          </p>
          <Button type="button" variant="secondary" className="mt-6 w-full" onClick={() => setSentTo(null)}>Use a different email</Button>
        </>
      ) : (
        <>
          <h1 id="sign-in-title" className={TITLE_CLS}>{copy.title}</h1>
          <form onSubmit={submit} noValidate className="mt-6 space-y-4">
            <p className="text-sm text-muted">{copy.intro}</p>
            <div>
              <Label htmlFor="sign-in-email">Email</Label>
              <Input id="sign-in-email" type="email" inputMode="email" autoComplete="email" autoFocus value={email}
                aria-invalid={problem?.kind === "invalid" || undefined} aria-describedby={problem ? "sign-in-error" : undefined}
                onChange={(e) => setEmail(e.target.value)} />
            </div>
            {problem ? (
              <p id="sign-in-error" role="alert" className="rounded-md bg-danger-tint p-3 text-sm text-fg-2">
                {problemText(problem)}
              </p>
            ) : null}
            <Button type="submit" className="w-full" disabled={pending || !email.trim()} aria-busy={pending}>
              {copy.action}
            </Button>
          </form>
          {flow === "sign-up" ? (
            <p className="mt-4 text-sm text-muted">Already signed up? <a href="/sign-in" className={LINK_CLS}>Sign in</a></p>
          ) : signUp ? (
            <p className="mt-4 text-sm text-muted">New here? <a href="/sign-up" className={LINK_CLS}>Sign up</a></p>
          ) : null}
        </>
      )}
    </section>
  );
}
