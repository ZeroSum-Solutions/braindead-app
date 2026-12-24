"use client";

import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { roleCan, type Permission } from "@zs/contracts";
import { z } from "zod";
import { ApiError, isApiError } from "./api";
import type { DemoControls } from "./api/demo/adapter";
import { defaultMessage } from "./api/errors";
import { DEMO_BUSINESS, DEMO_OWNER, DEMO_STAFF, DEMO_TENANT_ID } from "./api/demo/seed";
import { useApiRuntime } from "./api/react";

export type SignedOutReason = "expired" | "signed_out" | "no_access";
export type Session =
  | { status: "loading" }
  | { status: "signed_in"; tenantId: string; userId: string; role: "owner" | "staff"; businessName?: string; email?: string }
  | { status: "signed_out"; reason: SignedOutReason }
  | { status: "signing_out"; failed: boolean }
  | { status: "unavailable"; misconfigured?: boolean };

interface SessionValue {
  session: Session;
  signOut(reason: "expired" | "signed_out"): void;
  retry(): void;
  setBusinessName(name: string): void;
  /** Throws unless the company that this tab shows is still the one signed in. */
  checkCompany(): Promise<void>;
}
const SessionContext = createContext<SessionValue | null>(null);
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

/** True only on 2xx: server clears httpOnly cookies and revokes the Supabase session. */
export async function requestSignOut(fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    return (await fetchImpl("/api/sign-out", { method: "POST", credentials: "same-origin", cache: "no-store" })).ok;
  } catch { return false; }
}
const isEnded = (s: Session) => s.status === "signed_out" || s.status === "signing_out";
const readErrorCode = async (r: Response) => ((await r.json().catch(() => null)) as { error?: unknown } | null)?.error;

async function fetchSession(): Promise<Session> {
  try {
    const r = await fetch("/api/session", { cache: "no-store", credentials: "same-origin" });
    if (r.status === 401) return { status: "signed_out", reason: (await readErrorCode(r)) === "signed_out" ? "signed_out" : "expired" };
    if (r.status === 403) return { status: "signed_out", reason: "no_access" };
    if (r.status === 503) return { status: "unavailable", misconfigured: (await readErrorCode(r)) === "misconfigured" };
    return r.ok ? sessionFromBody(await r.json()) : { status: "unavailable" };
  } catch { return { status: "unavailable" }; }
}

export const OTHER_COMPANY = "You are signed in to another company now, in another tab. Nothing was sent. " +
  "Sign in to this company again there, or reload this page.";
/**
 * Every tab uses the same sign-in. After a sign-in to another company in a second tab, this tab still shows the first
 * company, and what it sends would go to the second.
 */
export async function assertSameCompany(tenantId: string, read: () => Promise<Session> = fetchSession): Promise<void> {
  const now = await read();
  if (now.status === "signed_in" && now.tenantId === tenantId) return;
  if (now.status === "signed_in") throw new ApiError("forbidden", OTHER_COMPANY, 403);
  if (now.status !== "signed_out") throw new ApiError("network", defaultMessage("network"));
  throw now.reason === "no_access" ? new ApiError("forbidden", defaultMessage("forbidden"), 403)
    : new ApiError("unauthorized", defaultMessage("unauthorized"), 401);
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
    void fetchSession().then((next) => { if (live) setSession((c) => (isEnded(c) ? c : next)); });
    return () => { live = false; };
  }, [mode, attempt]);
  const signOut = useCallback((reason: "expired" | "signed_out") => {
    // Never override an in-flight manual sign-out waiting for server confirmation.
    if (mode === "demo" || reason === "expired") { setSession((c) => (isEnded(c) ? c : { status: "signed_out", reason })); return; }
    if (signingOut.current) return;
    signingOut.current = true; setSession({ status: "signing_out", failed: false });
    void requestSignOut().then((ended) => {
      signingOut.current = false;
      setSession(ended ? { status: "signed_out", reason: "signed_out" } : { status: "signing_out", failed: true });
    });
  }, [mode]);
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
  const tenantId = session.status === "signed_in" ? session.tenantId : null;
  const checkCompany = useCallback(async () => {
    if (tenantId !== null) await assertSameCompany(tenantId, mode === "demo" && demo ? demo.readSession : fetchSession);
  }, [tenantId, mode, demo]);
  const value = useMemo(() => ({ session: shown, signOut, retry, setBusinessName, checkCompany }),
    [shown, signOut, retry, setBusinessName, checkCompany]);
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
