// image-port.md IM-17..IM-21: Kie.ai adapter against handwritten fixtures and injected fetch.
import type { ImagePreset } from "@zs/contracts";
import { describe, expect, it } from "vitest";
import { createKieImageWorkflowPort, ImageAdapterRefused, ImageOutcomeUnknown, KIE_HOSTS } from "../../src/images/index.js";
import { backgroundSize, KIE_MODELS, upscaleFactor } from "../../src/images/adapters/kie.js";
import { decodePng, encodeRgbaPng, readImageInfo } from "../../src/images/png.js";
import {
  cutout, endlessPng, expectAllowlist, expectBadConfig, expectKeyInHeaderOnly, expectWorkerAccepts,
  flat, json, makeClock, photo, png, presetInput, redir, stalled, type Route, type Seen,
} from "./fixtures.js";

const KEY = "kie_test_key_0123456789abcdef";
const UP_URL = "https://tempfile.redpandaai.co/zs-images/variant-src.png";
const RES_HOST = "https://tempfile.aiquickdraw.com";
const COSTS = { background_remove: 3_000, studio_background_swap: 9_000, upscale_2k: 6_000 };
const AUTH = { "api.kie.ai": `Bearer ${KEY}`, "kieai.redpandaai.co": `Bearer ${KEY}` };
const SRC_IMG = photo(256, 256);
const SOURCE = encodeRgbaPng(SRC_IMG);
const CUTOUT = cutout(SRC_IMG);
const BG = flat(512, 512, [200, 190, 180]);
const UP_SRC = encodeRgbaPng(photo(512, 256));
const UPSCALED = flat(2048, 1024, [10, 20, 30]);
const uploadOk = (url = UP_URL) => ({ success: true, code: 200, msg: "ok", data: { downloadUrl: url } });
const createOk = (taskId: string) => ({ code: 200, msg: "success", data: { taskId } });
const rec = (taskId: string, model: string, state: string, urls: string[] = []) => ({
  code: 200, msg: "success", data: { taskId, model, state, resultJson: state === "success" ? JSON.stringify({ resultUrls: urls }) : "" },
});
const inp = (preset: ImagePreset, bytes = preset === "upscale_2k" ? UP_SRC : SOURCE) => {
  const info = readImageInfo(bytes)!;
  const params = preset === "studio_background_swap"
    ? { aspectRatio: "source", backgroundDescription: "warm linen" } : { aspectRatio: "source" };
  return presetInput(preset, bytes, info.width, info.height, params);
};

type KieOpts = {
  states?: Partial<Record<string, string[]>>; files?: Partial<Record<string, Uint8Array>>;
  resultUrl?: (m: string) => string; override?: Partial<Record<"upload" | "create" | "record" | "file", Route>>;
};
function fakeKie(opts: KieOpts = {}) {
  const seen: Seen[] = [];
  const tasks = new Map<string, { model: string; polls: number }>();
  const files: Record<string, Uint8Array> = {
    [KIE_MODELS.cutout]: CUTOUT, [KIE_MODELS.background]: BG, [KIE_MODELS.upscale]: UPSCALED, ...opts.files,
  };
  const rUrl = opts.resultUrl ?? ((m: string) => `${RES_HOST}/r/${m.replace(/\W/g, "-")}.png`);
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    const entry: Seen = {
      url: String(url), method: init?.method ?? "GET", headers: { ...(init?.headers as Record<string, string>) },
      body: String(init?.body ?? ""), signal: init?.signal ?? null,
    };
    expect(init?.redirect).toBe("manual");
    seen.push(entry);
    const u = new URL(entry.url);
    if (u.pathname === "/api/file-base64-upload") return (opts.override?.upload ?? (() => json(uploadOk())))(entry);
    if (u.pathname === "/api/v1/jobs/createTask") {
      if (opts.override?.create) return opts.override.create(entry);
      const { model } = JSON.parse(entry.body) as { model: string };
      const id = `task${tasks.size + 1}_${model.split("/")[0]}`;
      tasks.set(id, { model, polls: 0 });
      return json(createOk(id));
    }
    if (u.pathname === "/api/v1/jobs/recordInfo") {
      if (opts.override?.record) return opts.override.record(entry);
      const id = u.searchParams.get("taskId")!;
      const task = tasks.get(id)!;
      const list = opts.states?.[task.model] ?? ["generating", "success"];
      const state = list[Math.min(task.polls++, list.length - 1)]!;
      return json(rec(id, task.model, state, state === "success" ? [rUrl(task.model)] : []));
    }
    if (opts.override?.file) return opts.override.file(entry);
    const model = Object.keys(files).find((m) => entry.url === rUrl(m));
    return model ? png(files[model]!) : new Response("missing", { status: 404 });
  };
  return { seen, fetcher: fetcher as unknown as typeof fetch };
}
function adapter(fetcher: typeof fetch, extra: { timeoutMs?: number; requestTimeoutMs?: number } = {}) {
  const { clock, sleep, sleeps } = makeClock("2026-10-24T09:00:00.000Z");
  const port = createKieImageWorkflowPort({
    apiKey: KEY, fetch: fetcher, clock, sleep, vendorCostMicros: COSTS, pollIntervalMs: 2_000, ...extra,
  });
  return { sleeps, port };
}
const creates = (seen: Seen[]) => seen.filter((s) => s.url.endsWith("/api/v1/jobs/createTask"));

describe("Kie presets end to end (IM-17)", () => {
  it("runs all presets, picks sizes, and sends key only in headers to Kie hosts", async () => {
    const k1 = fakeKie();
    const a1 = adapter(k1.fetcher);
    const rmIn = inp("background_remove");
    const rmOut = await a1.port.runPreset(rmIn);
    expect(k1.seen.map((s) => `${s.method} ${new URL(s.url).host}${new URL(s.url).pathname}`)).toEqual([
      "POST kieai.redpandaai.co/api/file-base64-upload", "POST api.kie.ai/api/v1/jobs/createTask",
      "GET api.kie.ai/api/v1/jobs/recordInfo", "GET api.kie.ai/api/v1/jobs/recordInfo",
      "GET tempfile.aiquickdraw.com/r/recraft-remove-background.png",
    ]);
    expect([a1.sleeps, JSON.parse(k1.seen[0]!.body).base64Data, JSON.parse(creates(k1.seen)[0]!.body)]).toEqual([
      [2_000], `data:image/png;base64,${Buffer.from(SOURCE).toString("base64")}`,
      { model: "recraft/remove-background", input: { image: UP_URL } },
    ]);
    expect(rmOut).toMatchObject({ contentType: "image/png", width: 256, height: 256, background: null,
      provenance: { adapter: "kie", modelId: "recraft/remove-background", promptText: null, providerJobId: "task1_recraft",
        vendorCostMicros: 3_000, workflowHash: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expectWorkerAccepts(rmIn, rmOut);

    const k2 = fakeKie();
    const swIn = inp("studio_background_swap");
    const swOut = await adapter(k2.fetcher).port.runPreset(swIn);
    expect(creates(k2.seen).map((s) => JSON.parse(s.body))).toEqual([
      { model: "recraft/remove-background", input: { image: UP_URL } },
      { model: "bytedance/seedream-v4-text-to-image",
        input: { prompt: "Studio product photo background: warm linen", image_size: "square_hd", image_resolution: "1K", max_images: 1 } },
    ]);
    expect(swOut.provenance).toMatchObject({
      modelId: "recraft/remove-background+bytedance/seedream-v4-text-to-image",
      promptText: "Studio product photo background: warm linen", providerJobId: "task1_recraft,task2_bytedance", vendorCostMicros: 9_000,
    });
    expect(decodePng(swOut.background!.bytes)).toMatchObject({ width: 256, height: 256 });
    expectWorkerAccepts(swIn, swOut);
    expectKeyInHeaderOnly(k2.seen, KEY, KIE_HOSTS, AUTH);

    const k3 = fakeKie();
    const upOut = await adapter(k3.fetcher).port.runPreset(inp("upscale_2k"));
    expect(JSON.parse(creates(k3.seen)[0]!.body))
      .toEqual({ model: "topaz/image-upscale", input: { image_url: UP_URL, upscale_factor: "4" } });
    expect(upOut).toMatchObject({ width: 2048, height: 1024, matte: null, background: null, bytes: UPSCALED,
      provenance: { modelId: "topaz/image-upscale", providerJobId: "task1_topaz" } });
    expect([upscaleFactor(512, 256), upscaleFactor(1100, 800), upscaleFactor(2048, 10), upscaleFactor(100, 100)]).toEqual([4, 2, 1, 8]);
    expect([backgroundSize(256, 256), backgroundSize(1600, 900), backgroundSize(600, 800)])
      .toEqual(["square_hd", "landscape_16_9", "portrait_4_3"]);
  });
});

describe("hosts, failures, lookup and allowlist (IM-6..IM-8, IM-17..IM-21)", () => {
  it.each<[string, KieOpts, ImagePreset, boolean]>([
    ["redirect upload", { override: { upload: () => redir() } }, "background_remove", true],
    ["foreign upload url", { override: { upload: () => json(uploadOk("https://files.elsewhere.example/x.png")) } },
      "background_remove", true],
    ["foreign result url", { resultUrl: () => "https://cdn.elsewhere.example/r.png" }, "background_remove", false],
    ["401 key redaction", { override: { create: () => json({ code: 401, msg: `bad key ${KEY}` }, 401) } }, "upscale_2k", false],
    ["failed task", { states: { [KIE_MODELS.cutout]: ["generating", "fail"] } }, "background_remove", false],
    ["402 submit", { override: { create: () => json({ code: 402, msg: "credits" }, 402) } }, "upscale_2k", false],
    ["body 422 submit", { override: { create: () => json({ code: 422, msg: "bad", data: null }) } }, "upscale_2k", false],
    ["404 result file", { override: { file: () => new Response("gone", { status: 404 }) } }, "background_remove", false],
    ["corrupt cutout bytes", { files: { [KIE_MODELS.cutout]: new Uint8Array([1, 2, 3]) } }, "background_remove", false],
    ["bad resultJson", { override: { record: (s) => {
      const id = new URL(s.url).searchParams.get("taskId");
      return json({ code: 200, data: { taskId: id, state: "success", resultJson: "{bad" } });
    } } }, "upscale_2k", false],
    ["resized cutout", { files: { [KIE_MODELS.cutout]: cutout(photo(128, 128)) } }, "background_remove", false],
    ["jpeg upscale", { files: { [KIE_MODELS.upscale]: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]) } }, "upscale_2k", false],
  ])("refuses %s without leaking key", async (_label, opts, preset, noCreates) => {
    const kie = fakeKie(opts);
    const err = await adapter(kie.fetcher, { timeoutMs: 60_000 }).port.runPreset(inp(preset)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageAdapterRefused);
    expect(String((err as Error).message)).not.toContain(KEY);
    if (noCreates) expect(creates(kie.seen)).toHaveLength(0);
    expect(kie.seen.some((s) => s.url.includes("elsewhere"))).toBe(false);
  });

  it("refuses oversized file stream and tiny cutout source before network", async () => {
    const stream = endlessPng();
    await expect(adapter(fakeKie({ override: { file: stream.response } }).fetcher).port.runPreset(inp("upscale_2k")))
      .rejects.toBeInstanceOf(ImageAdapterRefused);
    expect(stream.pulls()).toBeLessThanOrEqual(13);
    const tiny = fakeKie();
    await expect(adapter(tiny.fetcher).port.runPreset(inp("background_remove", encodeRgbaPng(photo(64, 64)))))
      .rejects.toBeInstanceOf(ImageAdapterRefused);
    expect(tiny.seen).toHaveLength(0);
  });

  it("maps 5xx/lost/stalled/timeout to ImageOutcomeUnknown without resubmitting", async () => {
    for (const create of [
      () => json({ code: 500 }, 500), () => json({ code: 402 }, 503), () => { throw new TypeError("hang up"); }, stalled,
    ]) {
      const kie = fakeKie({ override: { create } });
      await expect(adapter(kie.fetcher, { requestTimeoutMs: 20 }).port.runPreset(inp("upscale_2k")))
        .rejects.toBeInstanceOf(ImageOutcomeUnknown);
      expect(creates(kie.seen)).toHaveLength(1);
    }
    const hang = fakeKie({ states: { [KIE_MODELS.cutout]: ["generating"] } });
    const h1 = adapter(hang.fetcher, { timeoutMs: 10_000 });
    await expect(h1.port.runPreset(inp("background_remove")))
      .rejects.toMatchObject({ name: "ImageOutcomeUnknown", providerJobId: "task1_recraft" });
    expect(h1.sleeps.reduce((a, b) => a + b, 0)).toBe(10_000);
    const poll503 = fakeKie({ override: { record: () => json({ code: 500 }, 503) } });
    await expect(adapter(poll503.fetcher, { timeoutMs: 4_000 }).port.runPreset(inp("upscale_2k")))
      .rejects.toMatchObject({ name: "ImageOutcomeUnknown", providerJobId: "task1_topaz" });
  });

  it("looks up pending/done swap, failed, unknown ids, and lost bg submit", async () => {
    const k = fakeKie({ states: {
      [KIE_MODELS.cutout]: ["generating", "generating", "success"],
      [KIE_MODELS.background]: ["generating", "generating", "generating", "success"],
    } });
    const swIn = inp("studio_background_swap");
    const { port } = adapter(k.fetcher, { timeoutMs: 2_000 });
    const err = (await port.runPreset(swIn).catch((e: unknown) => e)) as ImageOutcomeUnknown;
    expect(err.providerJobId).toBe("task1_recraft,task2_bytedance");
    expect(await port.lookup(err.providerJobId!, swIn)).toEqual({ state: "pending" });
    const done = await port.lookup(err.providerJobId!, swIn);
    expect(done.state).toBe("done");
    if (done.state === "done") expectWorkerAccepts(swIn, done.output);
    expect(creates(k.seen)).toHaveLength(2);

    const kf = fakeKie({ states: { [KIE_MODELS.upscale]: ["fail"] } });
    const fp = adapter(kf.fetcher).port;
    await expect(fp.runPreset(inp("upscale_2k"))).rejects.toBeInstanceOf(ImageAdapterRefused);
    expect(await fp.lookup("task1_topaz", inp("upscale_2k"))).toEqual({ state: "failed" });
    const badIds: Array<[string, ImagePreset]> = [
      ["task1_recraft,", "studio_background_swap"], ["bad id!", "upscale_2k"],
      ["fal:up:0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "upscale_2k"],
    ];
    for (const [id, p] of badIds) expect(await fp.lookup(id, inp(p))).toEqual({ state: "pending" });

    let n = 0;
    const kl = fakeKie({ override: { create: (s) => ++n === 2
      ? json({ code: 500 }, 502) : json(createOk(`task${n}_${JSON.parse(s.body).model.split("/")[0]}`)) } });
    const lp = adapter(kl.fetcher).port;
    await expect(lp.runPreset(swIn)).rejects.toMatchObject({ name: "ImageOutcomeUnknown", providerJobId: "task1_recraft," });
    expect(await lp.lookup("task1_recraft,", swIn)).toEqual({ state: "pending" });
    expect(creates(kl.seen)).toHaveLength(2);
  });

  it("validates config and allowlist", () => {
    const { fetcher } = fakeKie();
    expectBadConfig((apiKey, vendorCostMicros) => createKieImageWorkflowPort({
      apiKey, fetch: fetcher, clock: { now: () => new Date() }, sleep: async () => {},
      vendorCostMicros: vendorCostMicros as typeof COSTS,
    }), KEY, COSTS);
    expectAllowlist("kie", adapter(fetcher).port);
  });
});
