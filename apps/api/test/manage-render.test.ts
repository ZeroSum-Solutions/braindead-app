import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// Booking link page (booking-self-service.md BS-10) in a minimal fake DOM.
const TOKEN = `zsm1_${"a".repeat(70)}`, MOVED = `zsm1_${"b".repeat(70)}`;
const source = readFileSync(new URL("../static/manage.js", import.meta.url), "utf8");
interface Fake { tag?: string; text?: string; attrs: Record<string, string>; listeners: Record<string, () => void>; children: Fake[] }
type Reply = { status: number; body: unknown; headers?: Record<string, string> } | "offline";
interface Req { method: string; path: string; headers: Record<string, string>; body?: string }
const VIEW = {
  state: "confirmed", businessName: "Test <b>Co</b>", serviceName: "Fitting",
  startsAt: "2026-11-09T17:00:00.000Z", endsAt: "2026-11-09T18:00:00.000Z",
  timeZone: "UTC", slotLengthMinutes: 60, canChange: true, movedTo: null,
};
const txt = (n: Fake): string => (n.text ?? "") + n.children.map(txt).join(" ");
const walk = (n: Fake, out: Fake[] = []): Fake[] => { out.push(n); n.children.forEach((c) => walk(c, out)); return out; };
const slotReply = (startsAt: string) => ({ status: 200, body: { slots: [{ startsAt, endsAt: "2026-11-10T10:00:00.000Z" }] } });

function page(replies: (r: Req) => Reply) {
  const renders: Fake[][] = [], calls: Req[] = [];
  const el = (tag: string): Fake & Record<string, unknown> => {
    const s: Fake & Record<string, unknown> = {
      tag, attrs: {}, listeners: {}, children: [],
      setAttribute(k: string, v: string) { s.attrs[k] = v; },
      addEventListener(k: string, fn: () => void) { s.listeners[k] = fn; },
      append(...ns: Fake[]) { s.children.push(...ns); }, replaceChildren(...ns: Fake[]) { renders.push(ns); },
      querySelector: () => null, focus() {},
    };
    return s;
  };
  const root = el("main");
  const createTextNode = (text: string): Fake => ({ text, attrs: {}, listeners: {}, children: [] });
  const document = { getElementById: () => root, createElement: el, createTextNode };
  let uuid = 0;
  const fetch = async (path: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
    const r: Req = { method: init.method ?? "GET", path, headers: init.headers, ...(init.body === undefined ? {} : { body: init.body }) };
    calls.push(r);
    const rep = replies(r); if (rep === "offline") throw new Error("offline");
    return { status: rep.status, headers: { get: (n: string) => rep.headers?.[n] ?? null }, json: () => Promise.resolve(rep.body) };
  };
  const history = { replaced: [] as string[], replaceState: (_s: unknown, _t: string, u: string) => { history.replaced.push(u); } };
  const settle = async () => { for (let i = 0; i < 30; i += 1) await Promise.resolve(); };
  const randomUUID = () => `00000000-0000-4000-8000-${String(++uuid).padStart(12, "0")}`;
  runInNewContext(source, {
    document, location: { pathname: `/manage/${TOKEN}`, search: "" }, history, URLSearchParams, Intl, Date, Promise,
    String, Object, Array, Map, Number, JSON, Math, fetch, crypto: { randomUUID },
  });
  const nodes = () => renders.at(-1)!.flatMap((n) => walk(n));
  const text = () => renders.at(-1)!.map(txt).join(" ");
  const click = async (label: string) => {
    const btn = nodes().find((n) => n.tag === "button" && txt(n).trim() === label);
    expect(btn, `button ${label}`).toBeDefined(); btn!.listeners.click!(); await settle();
  };
  const move = async () => {
    await settle(); await click("Pick another time");
    const btns = () => nodes().filter((n) => n.tag === "button");
    btns().find((n) => txt(n).includes("1 time"))!.listeners.click!(); await settle();
    btns().find((n) => !/Back/.test(txt(n)))!.listeners.click!(); await settle();
    await click("Move my appointment");
  };
  return { renders, calls, nodes, text, click, settle, history, move };
}

describe("booking link page", () => {
  it("escapes HTML, avoids null children, and renders Chicago time in words", async () => {
    const p = page(() => ({ status: 200, body: { ...VIEW, timeZone: "America/Chicago" } }));
    await p.settle();
    expect(p.calls[0]).toMatchObject({ method: "GET", path: `/public/v1/manage/${TOKEN}` });
    for (const ns of p.renders) expect(ns.every((n) => typeof n === "object" && n !== null)).toBe(true);
    expect(p.text()).toContain("Test <b>Co</b>"); expect(p.text()).toContain("11:00 AM");
    expect(p.text()).toContain("Times are in Central Time (Chicago), local time for Test <b>Co</b>.");
    expect(p.text()).not.toContain("America/Chicago");
    expect(p.nodes().some((n) => n.tag === "b")).toBe(false);
  });

  it.each([
    [{ ...VIEW, state: "cancelled", canChange: false }, "This appointment is cancelled", null],
    [{ ...VIEW, state: "started", canChange: false }, "has started", null],
    [{
      ...VIEW, state: "moved", canChange: false,
      movedTo: { startsAt: "2026-11-10T17:00:00.000Z", endsAt: "2026-11-10T18:00:00.000Z", token: MOVED },
    }, "was moved", `/manage/${MOVED}`],
  ])("shows terminal state %# without buttons", async (view, msg, href) => {
    const p = page(() => ({ status: 200, body: view }));
    await p.settle();
    expect(p.text()).toContain(msg); expect(p.nodes().some((n) => n.tag === "button")).toBe(false);
    if (href) expect(p.nodes().find((n) => n.tag === "a")!.attrs.href).toBe(href);
  });

  it.each([
    [409, { error: { code: "Conflict", details: { reason: "link_expired" } } }, "This link has expired"],
    [404, { error: { code: "NotFound" } }, "This link is not available"],
  ])("maps status %i to plain text", async (status, body, msg) => {
    const p = page(() => ({ status, body })); await p.settle(); expect(p.text()).toContain(msg);
  });

  it("retries offline/503/429, cancels with idempotent retry, and handles move/slot_unavailable", async () => {
    const seq: Reply[] = [
      "offline", { status: 503, body: null },
      { status: 429, body: { error: { code: "RateLimited" } }, headers: { "retry-after": "60" } }, { status: 200, body: VIEW },
    ];
    let i = 0; const fl = page(() => seq[i++]!);
    const checks = [
      ["could not reach", true], ["did not answer", true], ["Too many requests", false], ["Cancel appointment", false],
    ] as const;
    for (const [msg, noDead] of checks) {
      await fl.settle(); expect(fl.text()).toContain(msg);
      if (noDead) expect(fl.text()).not.toContain("This link is not available");
      if (i < seq.length) await fl.click("Try again");
    }

    let posts = 0;
    const cp = page((c) => c.method === "GET" ? { status: 200, body: VIEW }
      : (++posts === 1 ? "offline" : { status: 200, body: { ...VIEW, state: "cancelled", canChange: false } }));
    await cp.settle(); await cp.click("Cancel appointment");
    expect(cp.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    await cp.click("Yes, cancel it"); expect(cp.text()).toContain("We could not confirm your cancellation");
    await cp.click("Try again");
    const sent = cp.calls.filter((c) => c.method === "POST");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ path: `/public/v1/manage/${TOKEN}/cancel`, body: "{}" });
    expect(sent[0]!.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect([sent[1]!.headers["Idempotency-Key"], sent[1]!.body]).toEqual([sent[0]!.headers["Idempotency-Key"], sent[0]!.body]);
    expect(cp.text()).toContain("This appointment is cancelled");

    const startsAt = "2026-11-10T09:00:00.000Z", nt = `zsm1_${"c".repeat(70)}`;
    const ok = page((c) => c.path.includes("/slots") ? slotReply(startsAt)
      : (c.method === "POST" ? { status: 200, body: { view: { ...VIEW, startsAt, endsAt: "2026-11-10T10:00:00.000Z" }, token: nt } }
        : { status: 200, body: VIEW }));
    await ok.move();
    const mp = ok.calls.find((c) => c.method === "POST")!;
    expect([mp.path, JSON.parse(mp.body!), ok.history.replaced])
      .toEqual([`/public/v1/manage/${TOKEN}/reschedule`, { startsAt }, [`/manage/${nt}`]]);
    expect(ok.text()).toContain("Your appointment is moved");

    const lost = page((c) => c.path.includes("/slots") ? slotReply(startsAt)
      : (c.method === "POST" ? { status: 409, body: { error: { code: "Conflict", details: { reason: "slot_unavailable" } } } }
        : { status: 200, body: VIEW }));
    await lost.move();
    expect([lost.text().includes("That time was just taken"), lost.history.replaced]).toEqual([true, []]);
  });
});
