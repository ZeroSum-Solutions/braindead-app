import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
const KEY = `zsb1_${"a".repeat(64)}`;
const rd = (n: string) => readFileSync(new URL(`../static/${n}`, import.meta.url), "utf8");
const [bookerSrc, embedSrc, bookerCss] = [rd("booker.js"), rd("embed.js"), rd("booker.css")];
type FakeNode = { text?: string; children: unknown[] };
type Rgba = { r: number; g: number; b: number; a: number };
type RootRec = { props: Record<string, string>; attrs: Record<string, string> };
const NAMED: Record<string, Rgba> = {
  white: { r: 255, g: 255, b: 255, a: 1 }, black: { r: 0, g: 0, b: 0, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 }, transparent: { r: 0, g: 0, b: 0, a: 0 },};
function parseCol(value: string): Rgba | null {
  const v = value.trim().toLowerCase();
  if (NAMED[v]) return NAMED[v]!;
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v);
  if (hex) {
    const d = hex[1]!.length <= 4 ? hex[1]!.replace(/./g, "$&$&") : hex[1]!;
    const n = (i: number) => Number.parseInt(d.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: d.length === 8 ? n(6) / 255 : 1 };
  }
  const b = /^rgba?\((.*)\)$/.exec(v)?.[1]!.trim() ?? "";
  const m = /^(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d*\.?\d+))?$/.exec(b)
    ?? /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)(?:\s*\/\s*(\d*\.?\d+))?$/.exec(b);
  return m ? { r: +m[1]!, g: +m[2]!, b: +m[3]!, a: m[4] === undefined ? 1 : +m[4] } : null;
}
const lum = ({ r, g, b }: Rgba) => [r, g, b].map((v) => {
  const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}).reduce((acc, c, i) => acc + c * [0.2126, 0.7152, 0.0722][i]!, 0);
const ratio = (a: Rgba, b: Rgba) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi! + 0.05) / (lo! + 0.05); };
const fakeCss = { supports: (p: string, v: string) => p === "color" ? parseCol(v) !== null : !/[;{}]/.test(v) };
const fakeStyle = (n: { style?: { color?: string } }) => {
  const c = parseCol(n.style?.color ?? "") ?? { r: 0, g: 0, b: 0, a: 1 };
  return { color: c.a < 1 ? `rgba(${c.r}, ${c.g}, ${c.b}, ${c.a})` : `rgb(${c.r}, ${c.g}, ${c.b})` };
};
const intlIn = (timeZone: string) => ({
  ...Intl, DateTimeFormat: function (l?: string | string[], o?: Intl.DateTimeFormatOptions) {
    return new Intl.DateTimeFormat(l, { timeZone, ...o });
  } as unknown as typeof Intl.DateTimeFormat,}) as typeof Intl;

async function renderBooker(slotCount: number, o: {
  resourceZone?: string; visitorZone?: string; startsAt?: string; search?: string; root?: RootRec; embedded?: boolean;
} = {}): Promise<unknown[][]> {
  const renders: unknown[][] = [];
  const el = (): Record<string, unknown> => ({
    children: [] as unknown[], setAttribute() {}, addEventListener() {}, querySelector: () => null, focus() {}, remove() {}, style: {},
    append(...n: unknown[]) { (this.children as unknown[]).push(...n); }, replaceChildren(...n: unknown[]) { renders.push(n); },});
  const startsAt = o.startsAt ?? "2026-11-09T17:00:00.000Z";
  const endsAt = new Date(Date.parse(startsAt) + 1_800_000).toISOString();
  const win: Record<string, unknown> = { addEventListener() {} };
  win.parent = o.embedded ? { postMessage() {} } : win;
  runInNewContext(bookerSrc, {
    document: {
      getElementById: () => el(), createElement: el, addEventListener() {}, visibilityState: "visible",
      createTextNode: (text: string): FakeNode => ({ text, children: [] }), documentElement: {
        scrollHeight: 0, style: { setProperty(n: string, v: string) { if (o.root) o.root.props[n] = v; } },
        setAttribute(n: string, v: string) { if (o.root) o.root.attrs[n] = v; },},
      body: { append() {}, getBoundingClientRect: () => ({ height: 0 }) },},
    window: win, location: { pathname: `/book/${KEY}`, search: o.search ?? "" },
    URLSearchParams, CSS: fakeCss, getComputedStyle: fakeStyle, Intl: intlIn(o.visitorZone ?? "UTC"),
    Date, Promise, String, Object, Array, Map, setInterval: () => 0, fetch: (url: string) => Promise.resolve({
      status: 200, headers: { get: () => null }, json: () => Promise.resolve(url.includes("/slots")
        ? { slots: Array.from({ length: slotCount }, () => ({ startsAt, endsAt })) }
        : {
          businessName: "Test Co", title: "Book", description: "About",
          resources: [{ id: "r1", name: "Call", timeZone: o.resourceZone ?? "UTC", slotLengthMinutes: 30 }],
          disclosure: { version: "v1", text: "x" },}),}),});
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return renders;
}
const textOf = (nodes: unknown[]) => {
  const parts: string[] = [];
  const walk = (n: unknown) => {
    const it = n as FakeNode;
    if (typeof it?.text === "string") parts.push(it.text);
    for (const c of it?.children ?? []) walk(c);
  };
  for (const n of nodes) walk(n);
  return parts.join(" ");
};

describe("hosted booker, theme & embed (public-intake.md P-14, P-16)", () => {
  it("renders non-null nodes, labels zones, applies/rejects themes & checks 4.5:1 contrast", async () => {
    for (const n of [0, 3]) {
      const rs = await renderBooker(n); expect(rs.length).toBeGreaterThan(0);
      for (const nodes of rs) expect(nodes.every((x) => typeof x === "object" && x !== null)).toBe(true);
    }
    for (const [o, has, lacks] of [
      [{ resourceZone: "America/Chicago", visitorZone: "America/Los_Angeles", startsAt: "2026-11-11T07:00:00.000Z" },
        ["Wed, Nov 11", "Times are in Central Time (Chicago), local time for Test Co."],
        ["Tue, Nov 10", "shown under each one", "America/"]],
      [{ resourceZone: "America/Los_Angeles", visitorZone: "America/Los_Angeles" },
        ["Times are in Pacific Time (Los Angeles), local time for Test Co."], ["your time"]],
      [{ resourceZone: "Etc/GMT+8", visitorZone: "Etc/GMT+8" }, ["Times are in GMT-08:00, local time for Test Co."], ["GMT+8"]],
    ] as const) {
      const txt = textOf((await renderBooker(1, o)).at(-1)!);
      for (const s of has) expect(txt).toContain(s);
      for (const s of lacks) expect(txt).not.toContain(s);
    }
    const themed = async (search: string, embedded = false) => {
      const root: RootRec = { props: {}, attrs: {} }; await renderBooker(1, { search, root, embedded }); return root;
    };
    const q = (p: Record<string, string>) => `?${new URLSearchParams(p)}`;
    const DEF: Record<string, string> = {
      "--zs-bg": "#ffffff", "--zs-surface": "#ffffff", "--zs-ink": "#1d232a", "--zs-muted": "#5b6672",
      "--zs-accent": "#24577a", "--zs-accent-ink": "#ffffff", "--zs-danger": "#a3271f",};
    const COLORS = ["bg", "surface", "text", "muted", "accent", "accent-text", "border", "link", "error"];
    const readable = (p: Record<string, string>) => {
      const col = (n: string) => {
        const c = parseCol(p[n] ?? DEF[n] ?? p["--zs-accent"] ?? DEF["--zs-accent"]!)!; expect(c?.a).toBe(1); return c;
      };
      const [bg, sf, ac] = [col("--zs-bg"), col("--zs-surface"), col("--zs-accent")];
      const sel = { r: ac.r * 0.08 + sf.r * 0.92, g: ac.g * 0.08 + sf.g * 0.92, b: ac.b * 0.08 + sf.b * 0.92, a: 1 };
      for (const fg of ["--zs-ink", "--zs-muted", "--zs-danger", "--zs-link"])
        for (const g of [bg, sf, sel]) expect(ratio(col(fg), g), fg).toBeGreaterThanOrEqual(4.5);
      expect(ratio(col("--zs-accent-ink"), ac)).toBeGreaterThanOrEqual(4.5);
      if (p["--zs-field-bg"]) expect(ratio(parseCol(p["--zs-field-ink"]!)!, parseCol(p["--zs-field-bg"]!)!)).toBeGreaterThanOrEqual(4.5);
    };
    expect(await themed("?embed=1&channel=widget")).toEqual({ props: {}, attrs: {} });
    const dark = await themed(q({
      bg: "#111113", surface: "#000000", text: "#ffffff", muted: "#8a8a93", accent: "#5b4cff",
      "accent-text": "#ffffff", border: "#2a2a30", link: "#a99fff", error: "#ff6b5e",}));
    expect(dark.props).toMatchObject({
      "--zs-bg": "#111113", "--zs-surface": "#000000", "--zs-ink": "#ffffff", "--zs-muted": "#8a8a93", "--zs-accent": "#5b4cff",
      "--zs-line": "#2a2a30", "--zs-link": "#a99fff", "--zs-danger": "#ff6b5e",
      "--zs-field-bg": "#000000", "--zs-field-ink": "#ffffff", "--zs-check": "#5b4cff", "color-scheme": "dark",});
    readable(dark.props);
    for (const [n, v, css] of [
      ["text", "#333333", "--zs-ink"], ["muted", "rgb(80, 80, 80)", "--zs-muted"], ["accent", "#5b4cff", "--zs-accent"],
      ["accent-text", "white", "--zs-accent-ink"], ["border", "rgb(42 42 48)", "--zs-line"], ["link", "#1a1a1a", "--zs-link"],
      ["error", "#8b0000", "--zs-danger"], ["radius", "12px", "--zs-radius"],
      ["font", `Geist, -apple-system, "Segoe UI", sans-serif`, "--zs-font"], ["font", `"caption"`, "--zs-font"],
    ] as const) { const r = await themed(q({ [n]: v })); expect(r.props[css]).toBe(v); readable(r.props); }
    for (const v of ["transparent", "inherit", "initial", "unset", "revert", "currentcolor", "none", "notacolour",
      "banana", "rgb(1)", "rgb(1,2,3,)", "#ffffff00", "#0000", "rgba(0,0,0,0.5)",
    ]) for (const n of COLORS) expect((await themed(q({ [n]: v }))).props, `${n}=${v}`).toEqual({});
    for (const [n, v] of [
      ["bg", "red;}body{background:url(https://evil.test/x)}"], ["accent", "url(https://evil.test/x)"],
      ["text", "expression(alert(1))"], ["border", "var(--zs-ink)"], ["muted", "#12345"], ["surface", "rgb(1,2,3);color:red"],
      ["radius", "9999px"], ["radius", "calc(100vh)"], ["font", `x";}*{color:red}`], ["font", "Geist, url(https://evil.test/font.woff)"],
      ["font", `"</style><script>alert(1)</script>"`], ["font", "inherit"], ["font", "caption"],
      ["font", "Geist, revert"], ["link", "a".repeat(201)],] as const) expect((await themed(q({ [n]: v }))).props).toEqual({});
    expect((await themed(q({ accent: "#5b4cff", bg: "red}" }))).props).toEqual({ "--zs-accent": "#5b4cff", "--zs-check": "#5b4cff" });
    for (const params of [{ bg: "#000" }, { surface: "#000000" },
      Object.fromEntries(COLORS.map((n) => [n, "#ffffff"])), Object.fromEntries(COLORS.map((n) => [n, "#000000"])),
      { muted: "#ffffff" }, { text: "#ffffff" }, { bg: "#000000", surface: "#ffffff" }, { bg: "#767676" },
      { accent: "#ffff00", "accent-text": "#ffffff" }, { bg: "#111113", accent: "#5b4cff" },]) readable((await themed(q(params))).props);
    expect((await themed(q({ bg: "#000" }))).props).toMatchObject({
      "--zs-bg": "#000", "--zs-surface": "#000", "--zs-ink": "#ffffff", "color-scheme": "dark",});
    expect((await themed(q({ surface: "#000000" }))).props)
      .toMatchObject({ "--zs-bg": "#000000", "--zs-surface": "#000000", "--zs-ink": "#ffffff" });
    expect([(await themed(q({ muted: "#ffffff" }))).props, (await themed(q({ text: "#ffffff" }))).props,
      (await themed("?embed=1&header=0", true)).attrs, (await themed("?embed=1&header=1", true)).attrs, (await themed("?header=0")).attrs,
    ]).toEqual([{}, {}, { "data-header": "hidden" }, {}, {}]);
    const tok = (n: string) => new RegExp(`${n}:\\s*(#[0-9a-f]{6})`, "i").exec(bookerCss)?.[1] ?? "";
    const def = {
      text: tok("--zs-ink"), muted: tok("--zs-muted"), bg: tok("--zs-bg"), surface: tok("--zs-surface"),
      link: tok("--zs-accent"), error: tok("--zs-danger"), accent: tok("--zs-accent"), accentText: tok("--zs-accent-ink"),};
    expect(Object.values(def).every((h) => /^#[0-9a-f]{6}$/i.test(h))).toBe(true);
    for (const t of [def, {
      text: "#ffffff", muted: "#8a8a93", bg: "#111113", surface: "#000000",
      link: "#a99fff", error: "#ff6b5e", accent: "#5b4cff", accentText: "#ffffff",}]) for (const [fg, bg] of [
      [t.text, t.bg], [t.text, t.surface], [t.muted, t.bg], [t.muted, t.surface],
      [t.link, t.bg], [t.error, t.bg], [t.accentText, t.accent],
    ] as const) expect(ratio(parseCol(fg)!, parseCol(bg)!), `${fg}/${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it("embed.js forwards themes safely, clamps height, remounts, keeps first key, ignores bad keys", () => {
    const ORIGIN = "https://book.example.test"; const OTHER = `zsb1_${"Z".repeat(64)}`;
    type Frame = {
      src: string; title: string; style: Record<string, string>; contentWindow: object; parent: El | null; isConnected: boolean;
    };
    type El = { attrs: Record<string, string>; children: Frame[]; attached: boolean };
    const host = (els: Array<Record<string, string>>, vars: Record<string, string> = {}) => {
      const nodes: El[] = els.map((attrs) => ({ attrs: { ...attrs }, children: [], attached: true }));
      let obs: (() => void) | null = null;
      let onMsg: ((ev: { origin: string; source: unknown; data: unknown }) => void) | null = null;
      const api = new Map(nodes.map((n) => [n, {
        getAttribute: (k: string) => n.attrs[k] ?? null, setAttribute: (k: string, v: string) => { n.attrs[k] = v; },
        contains: (f: Frame) => n.children.includes(f),
        replaceChildren: (f: Frame) => { for (const old of n.children) old.parent = null; f.parent = n; n.children = [f]; },}]));
      runInNewContext(embedSrc, {
        window: { addEventListener: (t: string, fn: typeof onMsg) => { if (t === "message") onMsg = fn; } }, document: {
          currentScript: { src: `${ORIGIN}/embed.js` }, readyState: "complete", body: {}, createElement: (): Frame => ({
            src: "", title: "", style: {}, contentWindow: {}, parent: null,
            get isConnected() { return this.parent !== null && this.parent.attached; },}),
          querySelectorAll: () => nodes.filter((n) => n.attached && "data-zs-booking" in n.attrs).map((n) => api.get(n)),},
        MutationObserver: class { constructor(fn: () => void) { obs = fn; } observe() {} },
        getComputedStyle: () => ({ getPropertyValue: (n: string) => vars[n] ?? "" }),
        URL, URLSearchParams, Set, Map, WeakMap, Number, Math,});
      return {
        nodes, mutate: () => obs?.(), post: (origin: string, f: Frame | undefined, height: number) =>
          onMsg?.({ origin, source: f?.contentWindow, data: { type: "zs-booking:height", height } }),};
    };
    expect(host([{ "data-zs-booking": KEY }]).nodes[0]!.children[0]!.src).toBe(`${ORIGIN}/book/${KEY}?embed=1&channel=widget`);
    const fwd = new URL(host([{ "data-zs-booking": KEY, "data-zs-header": "hidden" }], {
      "--zs-booking-bg": " #111113", "--zs-booking-font": `Geist, "Segoe UI"`, "--zs-booking-accent-text": "#fff",
    }).nodes[0]!.children[0]!.src);
    expect(Object.fromEntries(fwd.searchParams))
      .toEqual({ embed: "1", channel: "widget", bg: "#111113", font: `Geist, "Segoe UI"`, "accent-text": "#fff", header: "0" });
    const enc = new URL(host([{ "data-zs-booking": KEY }], {
      "--zs-booking-bg": "red&embed=0#x", "--zs-booking-text": "a".repeat(201),}).nodes[0]!.children[0]!.src);
    expect([enc.searchParams.get("embed"), enc.searchParams.get("bg"), enc.searchParams.has("text")])
      .toEqual(["1", "red&embed=0#x", false]);
    const sized = host([{ "data-zs-booking": KEY }, { "data-zs-booking": KEY, "data-zs-min-height": "200" },
      { "data-zs-booking": KEY, "data-zs-min-height": "9000" }, { "data-zs-booking": KEY, "data-zs-min-height": "1" },]);
    expect(sized.nodes.map((n) => n.children[0]?.style.minHeight)).toEqual(["480px", "200px", "480px", "160px"]);
    const f0 = sized.nodes[0]!.children[0]!;
    sized.post("https://evil.test", f0, 900); sized.post(ORIGIN, undefined, 900);
    expect(f0.style.height).toBeUndefined();
    sized.post(ORIGIN, f0, 300); expect(f0.style).toMatchObject({ height: "300px", minHeight: "480px" });
    sized.post(ORIGIN, f0, 99999); expect(f0.style.height).toBe("4000px");
    const rm = host([{ "data-zs-booking": KEY }]); const n0 = rm.nodes[0]!; const first = n0.children[0]!;
    rm.mutate(); expect(n0.children[0]).toBe(first);
    n0.children = []; first.parent = null; rm.mutate();
    expect([n0.children.length, n0.children[0] === first, n0.children[0]!.src.includes(`/book/${KEY}?`)]).toEqual([1, false, true]);
    rm.post(ORIGIN, first, 900); expect(first.style.height).toBeUndefined();
    const late = host([{ id: "late" }]);
    expect(late.nodes[0]!.children).toHaveLength(0);
    late.nodes[0]!.attrs["data-zs-booking"] = KEY; late.mutate();
    expect(late.nodes[0]!.children[0]!.src).toContain(`/book/${KEY}?`);
    const rw = host([{ "data-zs-booking": KEY }]);
    rw.nodes[0]!.attrs["data-zs-booking"] = OTHER; rw.mutate();
    expect(rw.nodes[0]!.children[0]!.src).toContain(`/book/${KEY}?`);
    rw.nodes[0]!.children[0]!.parent = null; rw.nodes[0]!.children = []; rw.mutate();
    expect(rw.nodes[0]!.children[0]!.src).toContain(`/book/${KEY}?`);
    expect(host([{ "data-zs-booking": "zsb1_short" }, { "data-zs-booking": `${KEY}"><script>` }])
      .nodes.every((n) => n.children.length === 0)).toBe(true);
  });
});
