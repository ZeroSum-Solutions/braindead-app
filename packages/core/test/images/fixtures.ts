// Shared fixtures and IM-9/IM-17/IM-19 helpers for FAL and Kie image adapter tests.
import { expect, vi } from "vitest";
import { ValidationFailed, type ImagePreset } from "@zs/contracts";
import {
  findAllowedModel, IMAGE_MODEL_ALLOWLIST, ImageAdapterRefused, ImageOutcomeUnknown, isForbiddenModel,
  NON_COMMERCIAL_LICENSE, sha256Hex, type ImageWorkflowPort, type PresetInput, type PresetOutput,
} from "../../src/index.js";
import { checkMatte, checkProductPixels, composite, effectiveAlpha } from "../../src/images/compose.js";
import { decodePng, encodeRgbaPng, readImageInfo, type RgbaImage } from "../../src/images/png.js";

export const TENANT = "11111111-2222-4333-8444-555555555555", VARIANT = "66666666-7777-4888-9999-000000000001";
export type Seen = {
  readonly method: string; readonly url: string; readonly headers: Record<string, string>;
  readonly body: string; readonly signal?: AbortSignal | null;
};
export type Route = (seen: Seen) => Response | Promise<Response>;

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
export const png = (bytes: Uint8Array) =>
  new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": "image/png" } });
export const redir = (to = "https://x.example/", status = 302) => new Response(null, { status, headers: { location: to } });
export const endlessPng = () => {
  let pulls = 0;
  return {
    response: () => new Response(new ReadableStream<Uint8Array>({
      pull(c) { pulls += 1; c.enqueue(new Uint8Array(1024 * 1024)); },
    }), { status: 200, headers: { "content-type": "image/png" } }),
    pulls: () => pulls,
  };
};
export const stalled: Route = (s) =>
  new Promise<Response>((_, rej) => { s.signal?.addEventListener("abort", () => rej(s.signal!.reason)); });
export const makeClock = (startIso = "2026-10-24T10:00:00.000Z") => {
  let now = Date.parse(startIso);
  const sleeps: number[] = [];
  return { clock: { now: () => new Date(now) }, sleeps, sleep: async (ms: number) => { sleeps.push(ms); now += ms; } };
};
export function router(routes: Record<string, Route>) {
  const seen: Seen[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const entry: Seen = {
      method: init?.method ?? "GET", url: String(url), headers,
      body: typeof init?.body === "string" ? init.body : "", signal: init?.signal ?? null,
    };
    seen.push(entry);
    const route = routes[`${entry.method} ${entry.url}`];
    if (!route) throw new Error(`Unrouted ${entry.method} ${entry.url}`);
    return route(entry);
  });
  return { seen, fetcher: fetcher as unknown as typeof fetch };
}
export function photo(width: number, height: number): RgbaImage {
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1)
    rgba.set([(p * 7) & 0xff, (p * 3 + 40) & 0xff, (p * 11 + 9) & 0xff, 255], p * 4);
  return { width, height, rgba };
}
export function cutout(src: RgbaImage, { width, height } = { width: src.width, height: src.height }): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const d = Math.hypot((x - (width - 1) / 2) / (width * 0.35), (y - (height - 1) / 2) / (height * 0.35));
    const a = d <= 0.8 ? 255 : d >= 1 ? 0 : Math.round((255 * (1 - d)) / 0.2);
    const from = (Math.min(y, src.height - 1) * src.width + Math.min(x, src.width - 1)) * 4;
    rgba.set([(src.rgba[from]! + 3) & 0xff, src.rgba[from + 1]!, src.rgba[from + 2]!, a], (y * width + x) * 4);
  }
  return encodeRgbaPng({ width, height, rgba });
}
export function flat(w: number, h: number, rgb: readonly [number, number, number]): Uint8Array {
  const rgba = new Uint8Array(w * h * 4);
  for (let p = 0; p < w * h; p += 1) rgba.set([rgb[0], rgb[1], rgb[2], 255], p * 4);
  return encodeRgbaPng({ width: w, height: h, rgba });
}
export function presetInput(preset: ImagePreset, src: RgbaImage | Uint8Array, params: Record<string, unknown> = {}): PresetInput {
  const bytes = src instanceof Uint8Array ? src : encodeRgbaPng(src);
  const { width, height } = src instanceof Uint8Array ? readImageInfo(bytes)! : src;
  return {
    tenantId: TENANT, variantId: VARIANT, preset, params, idempotencyKey: VARIANT,
    source: { bytes, contentType: "image/png", sha256: sha256Hex(bytes), width, height },
  };
}
export function expectWorkerAccepts(input: PresetInput, output: PresetOutput) {
  expect([sha256Hex(output.bytes), sha256Hex(output.matte!.bytes)]).toEqual([output.sha256, output.matte!.sha256]);
  const src = decodePng(input.source.bytes), matte = checkMatte(output.matte!.bytes, src);
  expect(matte.ok).toBe(true);
  if (!matte.ok) return;
  const bg = output.background ? decodePng(output.background.bytes) : null;
  if (bg) expect([bg.width, bg.height]).toEqual([src.width, src.height]);
  expect(checkProductPixels(composite(src, matte.alpha, bg), effectiveAlpha(src, matte.alpha), decodePng(output.bytes)))
    .toEqual({ ok: true });
}
export function expectKeyInHeaderOnly(seen: readonly Seen[], key: string, hosts: ReadonlySet<string>, auth: Record<string, string>) {
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) {
    const u = new URL(s.url);
    expect([u.protocol, hosts.has(u.hostname), s.url.includes(key), s.body.includes(key), s.headers.authorization])
      .toEqual(["https:", true, false, false, auth[u.hostname]]);
  }
}
export async function expectRefusedNoKey(p: Promise<unknown>, key: string) {
  const err = await p.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ImageAdapterRefused);
  expect(String((err as Error).message)).not.toContain(key);
}
export async function expectSwapLookup(
  port: ImageWorkflowPort, swIn: PresetInput, jobId: string, onComplete?: () => void,
) {
  const err = (await port.runPreset(swIn).catch((e: unknown) => e)) as ImageOutcomeUnknown;
  expect([err.providerJobId, await port.lookup(err.providerJobId!, swIn)]).toEqual([jobId, { state: "pending" }]);
  onComplete?.();
  const done = await port.lookup(err.providerJobId!, swIn);
  expect(done.state).toBe("done");
  if (done.state === "done") expectWorkerAccepts(swIn, done.output);
}
export function expectAdapterChecks(
  adapter: "fal" | "kie", port: ImageWorkflowPort,
  build: (apiKey: string, costs: Record<string, number>) => unknown, key: string, costs: Record<string, number>, strict = false,
) {
  expect(() => build("", costs)).toThrow(expect.objectContaining({ code: "ValidationFailed" }));
  for (const c of [{}, { background_remove: 1, studio_background_swap: 2 }, { ...costs, upscale_2k: -1 }, { ...costs, upscale_2k: 1.5 }])
    expect(() => build(key, c)).toThrow(ValidationFailed);
  const named = (["background_remove", "studio_background_swap", "upscale_2k"] as const).map((p) => port.modelId(p));
  for (const id of named) {
    const entry = IMAGE_MODEL_ALLOWLIST.find((e) => e.adapter === adapter && e.modelId === id);
    expect([Boolean(entry), entry?.verified, NON_COMMERCIAL_LICENSE.test(entry?.license ?? ""), findAllowedModel(adapter, id)], id)
      .toEqual([true, false, false, null]);
    expect(entry!.license).toMatch(/TODO verify/);
    for (const part of id.split("+")) expect(isForbiddenModel(part)).toBe(false);
    if (strict) expect(id).not.toMatch(/dev|rmbg/i);
  }
  const all = IMAGE_MODEL_ALLOWLIST.filter((e) => e.adapter === adapter).map((e) => e.modelId);
  for (const id of all) expect(isForbiddenModel(id)).toBe(false);
  if (strict) expect(all.sort()).toEqual([...named].sort());
}
