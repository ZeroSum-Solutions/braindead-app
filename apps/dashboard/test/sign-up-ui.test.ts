// What a person sees while signing up (docs/requirements/sign-up.md SU-1, SU-11).
import { createElement as h, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SignInPage from "../src/app/sign-in/page";
import SignUpPage from "../src/app/sign-up/page";
import { AppShell } from "../src/components/shell/app-shell";
import { finishSignUp, SessionGate } from "../src/components/shell/session-gate";
import { askForLink, problemFromAddress, problemText } from "../src/components/shell/sign-in-view";
import { fetchSession, type Session } from "../src/lib/session";
import { renderScreen } from "./helpers/render";
import { LIMITER_SECRET } from "./helpers/shared-limiter";

const state = vi.hoisted(() => ({ session: { status: "loading" } as unknown, path: "/customers" }));
vi.mock("next/navigation", () => ({ usePathname: () => state.path, useRouter: () => ({ push: vi.fn() }), notFound: () => { throw new Error("not found"); },
  useSearchParams: () => new URLSearchParams() }));
vi.mock("../src/lib/session", async (original) => ({
  ...(await original<typeof import("../src/lib/session")>()), useSession: () => ({ session: state.session, retry: vi.fn(), signOut: vi.fn() }),
}));
const LIVE = { ZS_API_URL: "https://api.example.com", SUPABASE_URL: "https://x.supabase.co", SUPABASE_ANON_KEY: "k".repeat(24),
  DASHBOARD_SIGN_IN_LIMITER_SECRET: LIMITER_SECRET };
const env = (vars: Record<string, string>) => Object.entries({ DASHBOARD_SIGN_UP: "", VERCEL_ENV: "", ...vars }).forEach(([k, v]) => vi.stubEnv(k, v));
const show = (node: ReactElement, live = true) => renderScreen(node, { live }).replaceAll("<!-- -->", "").replaceAll("&#x27;", "'");
const gate = (session: Session) => { state.session = session; return show(h(SessionGate, null, "the page")); };

afterEach(() => vi.unstubAllEnvs());

describe("the sign-up page", () => {
  it("exists only while sign-up is on, and never in production", () => {
    for (const off of [{ ...LIVE }, { ...LIVE, DASHBOARD_SIGN_UP: "yes" }, { ...LIVE, DASHBOARD_SIGN_UP: "on", VERCEL_ENV: "production" }]) {
      env(off);
      expect(() => SignUpPage(), JSON.stringify(off)).toThrow("not found");
      const signIn = show(SignInPage());
      expect([signIn.includes("your invitation went to"), signIn.includes("/sign-up")]).toEqual([true, false]);
    }
    env({ ...LIVE, DASHBOARD_SIGN_UP: "on" });
    const [signUp, signIn] = [show(SignUpPage()), show(SignInPage())];
    for (const text of [">Sign up</h1>", "no card and no password", "Email me a sign-up link", 'href="/sign-in"']) expect(signUp).toContain(text);
    expect([signIn.includes('href="/sign-up"'), signIn.includes("invitation")]).toEqual([true, false]);
  });

  it("asks for the email only", () => {
    env({ ...LIVE, DASHBOARD_SIGN_UP: "on" });
    expect(show(SignUpPage()).match(/<input[^>]*>/g)).toEqual([expect.stringContaining('type="email"')]);
  });

  it("shows its form to a person who is signed out, as only the sign-in page does", () => {
    state.session = { status: "signed_out", reason: "signed_out" };
    for (const [path, open] of [["/sign-up", true], ["/sign-in", true], ["/customers", false]] as const) {
      state.path = path;
      const html = show(h(AppShell, null, "the page"));
      expect([html.includes("the page"), html.includes("You are signed out")], path).toEqual([open, !open]);
    }
  });

  it("says in the demo that no sign-up is needed", () => {
    env({ ZS_API_URL: "" });
    const html = show(SignUpPage(), false);
    expect([html.includes("It needs no sign-up."), html.includes("<input")]).toEqual([true, false]);
  });
});

describe("asking for the link", () => {
  it("posts to the page's own route and says what each answer means", async () => {
    const run = async (flow: "sign-in" | "sign-up", answer: () => Response) => {
      const send = vi.fn(async (..._args: Parameters<typeof fetch>) => answer()), problem = await askForLink(flow, "a@example.com", "/customers", send);
      expect([send.mock.calls[0]![0], JSON.parse(String(send.mock.calls[0]![1]!.body))]).toEqual([`/api/${flow}`, { email: "a@example.com", next: "/customers" }]);
      return problem && problemText(problem);
    };
    const status = (code: number, headers = {}) => () => new Response(null, { status: code, headers });
    for (const flow of ["sign-in", "sign-up"] as const) {
      expect(await run(flow, status(204))).toBeNull();
      expect(await run(flow, status(429, { "Retry-After": "61" }))).toContain("Wait 2 minutes,");
      expect(await run(flow, status(429, { "Retry-After": "43" }))).toContain("Wait 1 minute,");
      expect(await run(flow, status(400))).toContain("Enter your email address");
      expect(await run(flow, status(502))).toContain("We could not send your link");
      expect(await run(flow, () => { throw new TypeError("fetch failed"); })).toContain("You look offline");
    }
    expect(await run("sign-up", status(404))).toBe("Sign-up is closed right now.");
    expect(await run("sign-in", status(404))).toContain("We could not send your link");
  });

  it("explains the error a redirect brought along, and nothing else", () => {
    const text = (search: string) => { const problem = problemFromAddress(search); return problem && problemText(problem); };
    expect(text("?error=email_in_use")).toContain("already belongs to another business");
    expect(text("?error=link&next=%2Fcustomers")).toContain("expired or was already used");
    for (const nothing of ["", "?error=other", "?error=constructor", "?error=__proto__"]) expect(text(nothing), nothing).toBeNull();
  });
});

describe("a person whose link worked and who has no business yet", () => {
  it("sees it being started, and nobody else does", () => {
    const html = gate({ status: "signed_out", reason: "no_workspace", userId: "u" });
    for (const text of ["Starting your business", 'role="status"', "Your email address is confirmed."]) expect(html).toContain(text);
    expect(html).not.toContain("the page");
    for (const reason of ["no_access", "expired", "signed_out"] as const) expect(gate({ status: "signed_out", reason })).not.toContain("Starting your business");
    expect(gate({ status: "signed_in", tenantId: "t", userId: "u", role: "owner" })).toContain("the page");
  });

  it.each(["/sign-in", "/sign-up"])("starts the business on %s and stops on a switch", (path) => {
    state.path = path;
    state.session = { status: "signed_out", reason: "no_workspace", userId: "u" };
    const shell = () => show(h(AppShell, null, "email form"));
    expect(shell()).toContain("Starting your business");
    expect(shell()).not.toContain("email form");
    state.session = { status: "switched" };
    expect(shell()).toContain("This tab has stopped");
  });

  it("is told apart from a person who is not a member", async () => {
    const read = (status: number, error: string) => fetchSession(async () => Response.json({ error, userId: "u" }, { status }));
    expect(await read(403, "no_workspace")).toEqual({ status: "signed_out", reason: "no_workspace", userId: "u" });
    expect(await fetchSession(async () => Response.json({ error: "no_workspace" }, { status: 403 }))).toEqual({ status: "unavailable" });
    expect([await read(403, "no_access"), await read(403, "forbidden"), await read(401, "expired")]).toEqual(
      ["no_access", "no_access", "expired"].map((reason) => ({ status: "signed_out", reason })));
  });

  it("goes on to setup, back to the page, or says what went wrong", async () => {
    const run = async (answer: () => Response) => {
      const to = { replace: vi.fn(), reload: vi.fn() }, send = vi.fn(async () => answer());
      const problem = await finishSignUp("u", to, send);
      expect(send).toHaveBeenCalledExactlyOnceWith("/api/sign-up/finish", expect.objectContaining({
        method: "POST", credentials: "same-origin", cache: "no-store", headers: { "X-ZS-Sign-Up-User": "u" },
      }));
      return [problem, to.replace.mock.calls.flat(), to.reload.mock.calls.length];
    };
    const status = (code: number, headers = {}) => () => Response.json({}, { status: code, headers });
    expect(await run(() => Response.json({ setUp: true }))).toEqual([null, ["/setup"], 0]);
    expect(await run(() => Response.json({ setUp: false }))).toEqual([null, [], 1]);
    expect(await run(status(409))).toEqual([null, ["/sign-up?error=email_in_use"], 0]);
    expect(await run(status(412))).toEqual([null, [], 0]);
    for (const code of [401, 404]) expect(await run(status(code))).toEqual([null, [], 1]);
    for (const [wait, words] of [["30", "1 minute"], ["600", "10 minutes"], ["5400", "90 minutes"], ["7200", "about 2 hours"], [undefined, "60 minutes"]] as const) {
      expect(await run(status(429, wait ? { "Retry-After": wait } : {}))).toEqual([`Too many tries for now. Nothing is lost: try again in ${words}.`, [], 0]);
    }
    for (const code of [403, 500, 502]) expect(await run(status(code))).toEqual(["Nothing is lost: try again in a moment.", [], 0]);
    expect(await run(() => { throw new TypeError("fetch failed"); })).toEqual([expect.stringContaining("You look offline"), [], 0]);
  });
});
