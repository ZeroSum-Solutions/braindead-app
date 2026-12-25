"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { roleCan, type Permission } from "@zs/contracts";
import { z } from "zod";
import { unsubscribeHere } from "./alerts";
import { isApiError } from "./api";
import type { DemoControls } from "./api/demo/adapter";
import { DEMO_BUSINESS, DEMO_OWNER, DEMO_STAFF, DEMO_TENANT_ID } from "./api/demo/seed";
import { useApiRuntime } from "./api/react";
import { noteReason, onOtherSignIn, openedForHeader, setOpenedFor } from "./opened-for";

/** `no_workspace`: signed in, but signing up did not finish yet (sign-up.md SU-11). */
export type SignedOutReason = "expired" | "signed_out" | "no_access" | "no_workspace";
export type Session =
  | { status: "loading" }
  | { status: "signed_in"; tenantId: string; userId: string; role: "owner" | "staff"; businessName?: string; email?: string }
  | { status: "signed_out"; reason: Exclude<SignedOutReason, "no_workspace"> }
  | { status: "signed_out"; reason: "no_workspace"; userId: string }
  | { status: "signing_out"; failed: boolean }
  /** Another tab signed in as someone else, so this one has stopped. */
  | { status: "switched"; businessName?: string; email?: string }
  | { status: "unavailable"; misconfigured?: boolean };

interface SessionValue {
  session: Session;
  signOut(reason: "expired" | "signed_out"): void;
  retry(): void;
  setBusinessName(name: string): void;
}
export const SessionContext = createContext<SessionValue | null>(null);
const SessionBody = z.object({
  tenantId: z.string().min(1), userId: z.string().min(1), role: z.enum(["owner", "staff"]),
  businessName: z.string().optional(), email: z.string().optional(),
});

export function sessionFromBody(json: unknown): Session {
  const body = SessionBody.safeParse(json);
  if (!body.success) return { status: "unavailable" };
  const { businessName, email, ...member } = body.data;
  return {
    status: "signed_in", ...member,
    ...(businessName === undefined ? {} : { businessName }), ...(email === undefined ? {} : { email }),
  };
}
export function demoSession(demo: Pick<DemoControls, "currentActor"> | null): Session {
  const actor = demo?.currentActor() ?? { role: "owner" as const, userId: DEMO_OWNER.userId };
  const person = actor.role === "owner" ? DEMO_OWNER : DEMO_STAFF;
  return {
    status: "signed_in", tenantId: DEMO_TENANT_ID, userId: actor.userId,
    role: actor.role, businessName: DEMO_BUSINESS, email: person.email ?? "",
  };
}
declare global { interface Window { __zsQueryClient?: QueryClient } }

/**
 * True only on 2xx: server clears httpOnly cookies and revokes the Supabase session. It ends no one else's session. Only
 * then are alerts turned off here (A-20): after a refusal the browser's subscription can belong to somebody still signed in.
 */
export async function requestSignOut(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const r = await fetchImpl("/api/sign-out", { method: "POST", credentials: "same-origin", cache: "no-store", headers: openedForHeader() });
    if (r.status === 401) noteReason(((await r.json().catch(() => null)) as { error?: { details?: { reason?: unknown } } } | null)?.error?.details?.reason);
    if (r.ok) await unsubscribeHere();
    return r.ok;
  } catch { return false; }
}
export const isEnded = (s: Session) => s.status === "signed_out" || s.status === "signing_out" || s.status === "switched";
const readErrorCode = async (r: Response) => ((await r.json().catch(() => null)) as { error?: unknown } | null)?.error;

export async function fetchSession(fetchImpl: typeof fetch = fetch): Promise<Session> {
  try {
    const r = await fetchImpl("/api/session", { cache: "no-store", credentials: "same-origin" });
    if (r.status === 401) return { status: "signed_out", reason: (await readErrorCode(r)) === "signed_out" ? "signed_out" : "expired" };
    if (r.status === 403) {
      const body = await r.json() as { error?: unknown; userId?: unknown };
      if (body.error !== "no_workspace") return { status: "signed_out", reason: "no_access" };
      return typeof body.userId === "string" && body.userId
        ? { status: "signed_out", reason: "no_workspace", userId: body.userId } : { status: "unavailable" };
    }
    if (r.status === 503) return { status: "unavailable", misconfigured: (await readErrorCode(r)) === "misconfigured" };
    return r.ok ? sessionFromBody(await r.json()) : { status: "unavailable" };
  } catch { return { status: "unavailable" }; }
}

type Watched = { tenantId: string | null; userId: string };
/** What a new look at the session means for a tab opened as `mine`: null when nothing changed or nobody can say. */
export function sessionChange(mine: Watched, now: Session): Session | null {
  if (now.status === "signed_out") {
    if (now.reason !== "no_workspace") return now;
    return mine.tenantId === null && mine.userId === now.userId ? null : { status: "switched" };
  }
  if (now.status !== "signed_in" || ((mine.tenantId === null || now.tenantId === mine.tenantId) && now.userId === mine.userId)) return null;
  const { businessName, email } = now;
  return { status: "switched", ...(businessName === undefined ? {} : { businessName }), ...(email === undefined ? {} : { email }) };
}
/** All tabs share the session cookies, so a sign-in in one changes whose data the others get. A tab that opens tells the
 *  others, and each one looks again then and whenever the person comes back to it. Stops at the first change. */
export function watchSession(mine: Watched, onChange: (next: Session) => void, env: {
  read: () => Promise<Session>; view: EventTarget; page: EventTarget & { visibilityState: string }; channel: BroadcastChannel | null;
}): () => void {
  let [live, busy, again] = [true, false, false];
  const look = async () => {
    again = true; // A look that is under way may have read the cookies before they changed.
    if (busy) return;
    busy = true;
    while (live && again) {
      again = false;
      const change = sessionChange(mine, await env.read());
      if (live && change) { stop(); onChange(change); }
    }
    busy = false;
  };
  const onLook = () => void look(), onVisible = () => { if (env.page.visibilityState === "visible") onLook(); };
  const stop = () => {
    live = false;
    for (const type of ["focus", "pageshow"]) env.view.removeEventListener(type, onLook);
    env.page.removeEventListener("visibilitychange", onVisible); env.channel?.close();
  };
  for (const type of ["focus", "pageshow"]) env.view.addEventListener(type, onLook);
  env.page.addEventListener("visibilitychange", onVisible);
  env.channel?.addEventListener("message", onLook); env.channel?.postMessage("opened");
  return stop;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const { mode, demo } = useApiRuntime(), queryClient = useQueryClient();
  const [session, setSession] = useState<Session>(mode === "demo" ? demoSession(demo) : { status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [renamed, setRenamed] = useState<{ tenantId: string; name: string } | null>(null);
  const signingOut = useRef(false);

  useEffect(() => mode === "demo" && demo
    ? demo.onActorChange(() => setSession((c) => (c.status === "signed_in" ? demoSession(demo) : c))) : undefined, [mode, demo]);
  useEffect(() => {
    if (mode === "demo") return;
    let live = true;
    void fetchSession().then((next) => {
      if (!live) return;
      if (next.status === "signed_in") setOpenedFor(next); // Before a page asks for anything.
      // Bind "Use a different email" to this user even before there is a tenant.
      if (next.status === "signed_out" && next.reason === "no_workspace") setOpenedFor({ tenantId: "", userId: next.userId });
      setSession((c) => (isEnded(c) ? c : next));
    });
    return () => { live = false; };
  }, [mode, attempt]);
  const tenantId = session.status === "signed_in" ? session.tenantId : null;
  const userId = "userId" in session ? session.userId : null;
  useEffect(() => {
    if (mode === "demo" || userId === null) return;
    return watchSession({ tenantId, userId }, (next) => setSession((c) => ("userId" in c ? next : c)), {
      read: fetchSession, view: window, page: document, channel: typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("zs-session"),
    });
  }, [mode, tenantId, userId]);
  const signOut = useCallback((reason: "expired" | "signed_out") => {
    // A session that only ended keeps its alerts: the next one leads back through sign-in. The demo has no server to ask first.
    if (mode === "demo" && reason === "signed_out") void unsubscribeHere();
    // Never override an in-flight manual sign-out waiting for server confirmation.
    if (mode === "demo" || reason === "expired") { setSession((c) => (isEnded(c) ? c : { status: "signed_out", reason })); return; }
    if (signingOut.current) return;
    signingOut.current = true; setSession({ status: "signing_out", failed: false });
    void requestSignOut().then((ended) => {
      signingOut.current = false;
      setSession((c) => (c.status !== "signing_out" ? c : ended ? { status: "signed_out", reason: "signed_out" } : { ...c, failed: true }));
    });
  }, [mode]);
  // Runs before the caller sees the error, so the sign-out below comes too late to change the notice.
  useEffect(() => onOtherSignIn(() => setSession((c) => ("userId" in c || c.status === "signing_out" ? { status: "switched" } : c))), []);
  useEffect(() => {
    const sub = (ev: { type: string; action?: { type: string; error?: unknown } }) => {
      if (ev.type === "updated" && ev.action?.type === "error" && isApiError(ev.action.error, "unauthorized")) signOut("expired");
    };
    const off = [queryClient.getQueryCache().subscribe(sub), queryClient.getMutationCache().subscribe(sub)];
    return () => off.forEach((fn) => fn());
  }, [queryClient, signOut]);
  useEffect(() => { if (isEnded(session)) { void queryClient.cancelQueries(); queryClient.clear(); } }, [session, queryClient]);
  useEffect(() => {
    if (mode !== "demo") return;
    window.__zsQueryClient = queryClient; return () => { delete window.__zsQueryClient; };
  }, [mode, queryClient]);

  const retry = useCallback(() => { setSession({ status: "loading" }); setAttempt((n) => n + 1); }, []);
  const setBusinessName = useCallback((name: string) => setSession((c) => {
    if (c.status === "signed_in") setRenamed({ tenantId: c.tenantId, name });
    return c;
  }), []);
  const shown = useMemo<Session>(() =>
    session.status === "signed_in" && renamed?.tenantId === session.tenantId ? { ...session, businessName: renamed.name } : session,
  [session, renamed]);
  const value = useMemo(() => ({ session: shown, signOut, retry, setBusinessName }), [shown, signOut, retry, setBusinessName]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used inside <SessionProvider>");
  return value;
}
export interface Identity { businessName?: string; email?: string; role: "owner" | "staff" }
const useSignedIn = () => { const { session } = useSession(); return session.status === "signed_in" ? session : null; };
export function useIdentity(): Identity | null {
  const s = useSignedIn();
  if (!s) return null;
  const { businessName, email, role } = s;
  return { role, ...(businessName === undefined ? {} : { businessName }), ...(email === undefined ? {} : { email }) };
}
export const useTenantId = () => useSignedIn()?.tenantId ?? null;
export const useCan = (p: Permission) => { const s = useSignedIn(); return s !== null && roleCan(s.role, p); };

export const APPROVE_REPLIES: Permission = "approve", READ_RESULTS: Permission = "reports", READ_BILLING: Permission = "billing";
export const MANAGE_AGENTS: Permission = "agents", MANAGE_CATALOG: Permission = "publish", MANAGE_BUSINESS: Permission = "business";
export const EXPORT_DATA: Permission = "export";
