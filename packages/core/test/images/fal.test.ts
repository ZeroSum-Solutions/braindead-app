// image-port.md IM-17..IM-21: FAL queue adapter against handwritten fixtures and injected fetch.
import type { ImagePreset } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { createFalImageWorkflowPort, FAL_HOSTS, ImageAdapterRefused, ImageOutcomeUnknown } from "../../src/index.js";
import { encodeRgbaPng, readImageInfo, type RgbaImage } from "../../src/images/png.js";
import {
  cutout, endlessPng, expectAllowlist, expectBadConfig, expectKeyInHeaderOnly, expectWorkerAccepts,
  flat, json, makeClock, photo, png, presetInput, redir, router, stalled, type Route,
} from "./fixtures.js";

const KEY = "fal_test_key_7c1d9e0b4a2f";
const QUEUE = "https://queue.fal.run";
const MEDIA = "https://v3.fal.media/files/zs-test";
const COSTS: Record<ImagePreset, number> = { background_remove: 3_000, studio_background_swap: 9_000, upscale_2k: 5_000 };
const MID = "4b0e5f8a-1c2d-4e3f-9a8b-7c6d5e4f3a21";
const BID = "9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a";
const UID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const AUTH = { "queue.fal.run": `Key ${KEY}` };
const M_STATUS = `GET ${QUEUE}/fal-ai/birefnet/requests/${MID}/status`;
const submitBody = (app: string, id: string) => ({
  request_id: id, status_url: `${QUEUE}/${app}/requests/${id}/status`,
  response_url: `${QUEUE}/${app}/requests/${id}`, cancel_url: `${QUEUE}/${app}/requests/${id}/cancel`,
});
const errBody = { detail: [{ loc: ["body", "image_url"], msg: "test error", type: "value_error" }], error_type: "validation_error" };
const imgRes = (url: string, width = 32, height = 32) => json({ image: { url, width, height } });
type QState = "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED";

function job(model: string, id: string, name: string, bytes: Uint8Array, w: number, h: number, many = false) {
  const app = model.split("/").slice(0, 2).join("/");
  const url = `${MEDIA}/${name}`;
  const state = {
    statuses: ["IN_QUEUE", "IN_PROGRESS", "COMPLETED"] as QState[],
    submit: () => json(submitBody(app, id)),
    result: () => json(many
      ? { images: [{ url, content_type: "image/png", width: w, height: h }], seed: 4242 }
      : { image: { url, content_type: "image/png", width: w, height: h } }),
  };
  const routes: Record<string, Route> = {
    [`POST ${QUEUE}/${model}`]: () => state.submit(),
    [`GET ${QUEUE}/${app}/requests/${id}/status`]: () => {
      const s = state.statuses.length > 1 ? state.statuses.shift()! : state.statuses[0]!;
      return json({ status: s, request_id: id, response_url: `${QUEUE}/${app}/requests/${id}` }, s === "COMPLETED" ? 200 : 202);
    },
    [`GET ${QUEUE}/${app}/requests/${id}`]: () => state.result(),
    [`GET ${url}`]: () => png(bytes),
  };
  return { routes, state, url };
}
function harness(routes: Record<string, Route>, extra: { requestTimeoutMs?: number } = {}) {
  const { clock, sleep, sleeps } = makeClock();
  const { seen, fetcher } = router(routes);
  const port = createFalImageWorkflowPort({
    apiKey: KEY, fetch: fetcher, clock, sleep, vendorCostMicros: COSTS, pollIntervalMs: 1_000, timeoutMs: 5_000, ...extra,
  });
  return { port, seen, sleeps, posts: () => seen.filter((e) => e.method === "POST") };
}
const inp = (preset: ImagePreset, img: RgbaImage, params: Record<string, unknown> = {}) =>
  presetInput(preset, encodeRgbaPng(img), img.width, img.height, params);
const src = photo(32, 32);
const rmIn = inp("background_remove", src);
const swIn = inp("studio_background_swap", src, { backgroundDescription: "slate" });
const matteJob = () => job("fal-ai/birefnet/v2", MID, "cutout-1.png", cutout(src), 32, 32);
const bgJob = (w = 32, h = 32) => job("fal-ai/flux/schnell", BID, "bg.png", flat(w, h, [200, 190, 180]), w, h, true);
const upJob = (w = 2048, h = 1024) => job("fal-ai/esrgan", UID, "up.png", flat(w, h, [10, 20, 30]), w, h);

describe("FAL presets end to end (IM-17)", () => {
  it("runs background_remove, studio_background_swap, upscale_2k, and caps tiny upscale scale", async () => {
    const matte = matteJob();
    const rm = harness(matte.routes);
    const rmOut = await rm.port.runPreset(rmIn);
    expect([rm.posts().length, rm.posts()[0]!.url, rm.sleeps])
      .toEqual([1, `${QUEUE}/fal-ai/birefnet/v2`, [1_000, 1_000]]);
    const b64 = Buffer.from(rmIn.source.bytes).toString("base64");
    expect(JSON.parse(rm.posts()[0]!.body)).toEqual({ image_url: `data:image/png;base64,${b64}`, output_format: "png" });
    expect(rmOut).toMatchObject({ contentType: "image/png", width: 32, height: 32, background: null,
      provenance: { adapter: "fal", modelId: "fal-ai/birefnet/v2", promptText: null, providerJobId: `fal:rm:${MID}`,
        vendorCostMicros: 3_000, workflowHash: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(rm.port.modelId("background_remove")).toBe(rmOut.provenance.modelId);
    expect(rm.seen.filter((e) => e.url === matte.url)).toHaveLength(1);
    expectWorkerAccepts(rmIn, rmOut);
    expectKeyInHeaderOnly(rm.seen, KEY, FAL_HOSTS, AUTH);

    const sw = harness({ ...matteJob().routes, ...bgJob(64, 48).routes });
    const swapIn = inp("studio_background_swap", src, { backgroundDescription: "warm grey linen" });
    const swOut = await sw.port.runPreset(swapIn);
    expect(sw.posts().map((e) => e.url)).toEqual([`${QUEUE}/fal-ai/birefnet/v2`, `${QUEUE}/fal-ai/flux/schnell`]);
    expect(JSON.parse(sw.posts()[1]!.body)).toEqual({
      prompt: "Studio product photo background: warm grey linen", image_size: { width: 32, height: 32 },
      num_images: 1, output_format: "png", enable_safety_checker: true,
    });
    expect(swOut.provenance).toMatchObject({
      adapter: "fal", modelId: "fal-ai/birefnet/v2+fal-ai/flux/schnell",
      promptText: "Studio product photo background: warm grey linen", providerJobId: `fal:sw:${MID}.${BID}`, vendorCostMicros: 9_000,
    });
    expect(swOut.background).not.toBeNull();
    expectWorkerAccepts(swapIn, swOut);
    expectKeyInHeaderOnly(sw.seen, KEY, FAL_HOSTS, AUTH);

    const up = harness(upJob().routes);
    const upOut = await up.port.runPreset(inp("upscale_2k", photo(512, 256)));
    expect(JSON.parse(up.posts()[0]!.body)).toMatchObject({ scale: 4, model: "RealESRGAN_x4plus", output_format: "png" });
    expect(upOut).toMatchObject({ width: 2048, height: 1024, matte: null, background: null,
      provenance: { modelId: "fal-ai/esrgan", providerJobId: `fal:up:${UID}`, vendorCostMicros: 5_000 } });
    expectKeyInHeaderOnly(up.seen, KEY, FAL_HOSTS, AUTH);

    const tiny = upJob(800, 400);
    tiny.state.statuses = ["COMPLETED"];
    const th = harness(tiny.routes);
    await th.port.runPreset(inp("upscale_2k", photo(100, 50)));
    expect(JSON.parse(th.posts()[0]!.body)).toMatchObject({ scale: 8 });
  });
});

describe("hosts, redirects, refusals and oversize (IM-6, IM-17)", () => {
  it.each<[string, (m: ReturnType<typeof matteJob>) => Record<string, Route>, string?]>([
    ["submit redirect", (m) => ((m.state.submit = () => redir()), m.routes)],
    ["status redirect", (m) => ({ ...m.routes, [M_STATUS]: () => redir("https://x.example/", 307) })],
    ["foreign result https", (m) => ((m.state.result = () => imgRes("https://elsewhere.example/c.png")), m.routes), "elsewhere"],
    ["plain http result", (m) => ((m.state.result = () => imgRes("http://v3.fal.media/c.png")), m.routes), "http://"],
    ["data url result", (m) => ((m.state.result = () => imgRes("data:image/png;base64,AAAA")), m.routes), "data:"],
    ["foreign status_url", (m) => {
      m.state.submit = () => json({ ...submitBody("fal-ai/birefnet", MID), status_url: `https://col.example/${MID}` });
      return m.routes;
    }, "col.example"],
    ["422 submit", (m) => ((m.state.submit = () => json({ detail: "refused" }, 422)), m.routes)],
    ["422 result", (m) => ((m.state.result = () => json(errBody, 422)), m.routes)],
    ["error-typed 500", (m) => ((m.state.result = () => json({ detail: "gone" }, 500, { "x-fal-error-type": "x" })), m.routes)],
  ])("refuses %s without leaking key or following bad URL", async (_label, build, forbidden) => {
    const { port, seen } = harness(build(matteJob()));
    const err = await port.runPreset(rmIn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageAdapterRefused);
    expect(String((err as Error).message)).not.toContain(KEY);
    if (forbidden) expect(seen.some((e) => e.url.includes(forbidden))).toBe(false);
  });

  it("refuses resized cut-out and oversized result stream", async () => {
    const small = job("fal-ai/birefnet/v2", MID, "c.png", cutout(src, { width: 16, height: 16 }), 16, 16);
    await expect(harness(small.routes).port.runPreset(rmIn)).rejects.toBeInstanceOf(ImageAdapterRefused);
    const big = matteJob();
    const stream = endlessPng();
    big.routes[`GET ${big.url}`] = stream.response;
    await expect(harness(big.routes).port.runPreset(rmIn)).rejects.toBeInstanceOf(ImageAdapterRefused);
    expect(stream.pulls()).toBeLessThanOrEqual(13);
  });
});

describe("unknown outcomes, lookup and config (IM-7, IM-8, IM-18..IM-21)", () => {
  it.each<[string, (m: ReturnType<typeof matteJob>) => Record<string, Route>, string | null, number?]>([
    ["timeout", (m) => ((m.state.statuses = ["IN_QUEUE"]), m.routes), `fal:rm:${MID}`],
    ["503 status", (m) => ({ ...m.routes, [M_STATUS]: () => json({}, 503) }), `fal:rm:${MID}`],
    ["lost submit", (m) => ((m.state.submit = () => { throw new TypeError("hang up"); }), m.routes), null],
    ["stalled poll", (m) => ({ ...m.routes, [M_STATUS]: stalled }), `fal:rm:${MID}`, 20],
  ])("maps %s to ImageOutcomeUnknown", async (_label, build, jobId, requestTimeoutMs) => {
    const h = harness(build(matteJob()), requestTimeoutMs ? { requestTimeoutMs } : {});
    await expect(h.port.runPreset(rmIn)).rejects.toMatchObject({ name: "ImageOutcomeUnknown", providerJobId: jobId });
    expect(h.posts()).toHaveLength(1);
  });

  it("looks up pending/done swap, failed, partial/foreign ids, 5xx bg submit, and upscale", async () => {
    const bg = bgJob();
    bg.state.statuses = ["IN_PROGRESS"];
    const sw = harness({ ...matteJob().routes, ...bg.routes });
    const err = (await sw.port.runPreset(swIn).catch((e: unknown) => e)) as ImageOutcomeUnknown;
    expect(err.providerJobId).toBe(`fal:sw:${MID}.${BID}`);
    expect(await sw.port.lookup(err.providerJobId!, swIn)).toEqual({ state: "pending" });
    bg.state.statuses = ["COMPLETED"];
    const done = await sw.port.lookup(err.providerJobId!, swIn);
    expect(done.state).toBe("done");
    if (done.state === "done") expectWorkerAccepts(swIn, done.output);
    expect(sw.posts()).toHaveLength(2);
    expectKeyInHeaderOnly(sw.seen, KEY, FAL_HOSTS, AUTH);

    const bg503 = bgJob();
    bg503.state.submit = () => json({}, 503);
    const h503 = harness({ ...matteJob().routes, ...bg503.routes });
    await expect(h503.port.runPreset(swIn)).rejects.toMatchObject({ name: "ImageOutcomeUnknown", providerJobId: `fal:sw:${MID}` });
    expect(await h503.port.lookup(`fal:sw:${MID}`, swIn)).toEqual({ state: "pending" });

    const fail = matteJob();
    fail.state.statuses = ["COMPLETED"];
    fail.state.result = () => json(errBody, 422);
    const hf = harness(fail.routes);
    expect(await hf.port.lookup(`fal:rm:${MID}`, rmIn)).toEqual({ state: "failed" });
    for (const id of [`fal:up:${MID}`, "task1_recraft", "fal:rm:../../x"]) {
      expect(await hf.port.lookup(id, rmIn)).toEqual({ state: "pending" });
    }
    expect(await hf.port.lookup(`fal:sw:${MID}`, swIn)).toEqual({ state: "pending" });

    const up = upJob();
    up.state.statuses = ["COMPLETED"];
    const upAns = await harness(up.routes).port.lookup(`fal:up:${UID}`, inp("upscale_2k", photo(512, 256)));
    expect(upAns.state === "done" && readImageInfo(upAns.output.bytes)).toEqual({ contentType: "image/png", width: 2048, height: 1024 });
  });

  it("validates config, allowlist, and hosts", () => {
    const { fetcher } = router({});
    expectBadConfig((apiKey, vendorCostMicros) => createFalImageWorkflowPort({
      apiKey, fetch: fetcher, clock: { now: () => new Date() }, sleep: async () => {},
      vendorCostMicros: vendorCostMicros as typeof COSTS,
    }), KEY, COSTS);
    expectAllowlist("fal", harness({}).port, true);
    expect(FAL_HOSTS.has("queue.fal.run")).toBe(true);
    for (const host of FAL_HOSTS) expect(host).toMatch(/(^|\.)fal\.(run|media)$/);
  });
});
