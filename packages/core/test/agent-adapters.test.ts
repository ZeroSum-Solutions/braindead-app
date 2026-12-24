import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_KINDS, ValidationFailed, followUpDraftSchema } from "@zs/contracts";
import {
  AGENT_KIND_LANES, CEREBRAS_DEFAULT_MODEL, DEEPSEEK_DEFAULT_MODEL, VENDOR_MODEL_PRICES, createCerebrasModel,
  createDeepSeekModel, createFakeTextModel, createFollowUpModel, modelForLane, priceUsage, worstCase,
  type FetchLike, type TextModelRequest,
} from "../src/index.js";
import { createChatCompletionsModel } from "../src/agents/adapters/chat-completions.js";
import { PROVIDER_FRAMING_TOKENS } from "../src/agents/cost.js";
import { suggestionRequest } from "../src/templates/suggest.js";
import { rejected } from "./edge-helpers.js";

type Sent = { url: string; headers: Record<string, string>; body: Record<string, unknown>; signal?: AbortSignal | undefined };
const replay = (name: string) => {
  const sent: Sent[] = [];
  const rec = JSON.parse(readFileSync(fileURLToPath(
    new URL(`./fixtures/model/${name}.json`, import.meta.url)), "utf8")) as { status: number; body: unknown };
  const fetch: FetchLike = async (url, init) => {
    sent.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown>, signal: init.signal });
    return { ok: rec.status >= 200 && rec.status < 300, status: rec.status, json: async () => rec.body };
  };
  return { fetch, sent };
};
const req: TextModelRequest = {
  system: "You write one short follow-up email.", input: { customer: "Halden Rowe", note: "Do you have parking?" },
  schema: followUpDraftSchema, maxOutputTokens: 600,
};

describe("Cerebras & DeepSeek adapters", () => {
  it("Cerebras posts schema-constrained request, prices usage, handles reasoning_effort and extraBody", async () => {
    const { fetch, sent } = replay("cerebras-ok"), model = createCerebrasModel({ apiKey: "test-key", fetch });
    expect(model).toMatchObject({ lane: "personal_data", model: CEREBRAS_DEFAULT_MODEL });
    const res = await model.complete(req);
    expect(res).toEqual({
      output: { subject: "Parking at Halden Rowe", body: "Hi Halden, yes, there is free parking behind the building." },
      usage: { inputTokens: 412, outputTokens: 58 }, model: CEREBRAS_DEFAULT_MODEL, providerRequestId: "chatcmpl-cb-4f1c9a7e",
    });
    expect([followUpDraftSchema.safeParse(res.output).success, priceUsage(VENDOR_MODEL_PRICES, res.model, res.usage),
      sent[0]!.url, sent[0]!.headers.authorization, "max_tokens" in sent[0]!.body])
      .toEqual([true, 188, "https://api.cerebras.ai/v1/chat/completions", "Bearer test-key", false]);
    expect(sent[0]!.body).toMatchObject({
      model: CEREBRAS_DEFAULT_MODEL, max_completion_tokens: 600, reasoning_effort: "low", stream: false,
      response_format: { type: "json_schema", json_schema: { strict: true,
        schema: { type: "object", additionalProperties: false, required: ["subject", "body"] } } },
      messages: [{ role: "system", content: req.system }, { role: "user", content: JSON.stringify(req.input) }],
    });
    const oss = replay("cerebras-ok"), other = replay("cerebras-ok"), col = replay("cerebras-ok");
    await createCerebrasModel({ apiKey: "k", fetch: oss.fetch, model: "gpt-oss-120b" }).complete(req);
    await createCerebrasModel({ apiKey: "k", fetch: other.fetch, model: "qwen-3.8-27b" }).complete(req);
    expect([oss.sent[0]!.body.reasoning_effort, "reasoning_effort" in other.sent[0]!.body]).toEqual(["low", false]);
    await createChatCompletionsModel({
      lane: "personal_data", vendor: "test", baseUrl: "https://api.cerebras.ai/v1", apiKey: "k",
      model: "gpt-oss-120b", fetch: col.fetch, maxTokensParameter: "max_completion_tokens",
      extraBody: { model: "other", messages: "x", max_completion_tokens: "9999", temperature: "2",
        stream: "true", response_format: "text", reasoning_effort: "low" },
      jsonMode: (r) => ({ responseFormat: { type: "json_object" }, system: r.system }),
    }).complete(req);
    expect(col.sent[0]!.body).toMatchObject({ model: "gpt-oss-120b", max_completion_tokens: 600, temperature: 0.2,
      stream: false, response_format: { type: "json_object" }, reasoning_effort: "low" });
    expect(Array.isArray(col.sent[0]!.body.messages)).toBe(true);
    const fu = createFollowUpModel(createCerebrasModel({ apiKey: "k", fetch: replay("cerebras-ok").fetch }));
    expect(fu).toMatchObject({ lane: "personal_data", model: CEREBRAS_DEFAULT_MODEL });
    const prompt = { businessName: "H", customerName: "K", askedAt: "2026-10-20T10:00:00.000Z", note: "P?", booking: null };
    expect((await fu.draft(prompt as never)).usage).toEqual({ inputTokens: 412, outputTokens: 58 });
  });

  it("handles truncated text, 429 redaction, wrong shape and abort signals safely", async () => {
    const trunc = await createCerebrasModel({ apiKey: "k", fetch: replay("cerebras-truncated").fetch }).complete(req);
    expect(trunc).toMatchObject({ output: '{"subject":"Parking at Hal', usage: { inputTokens: 300, outputTokens: 600 } });
    const err = await rejected(createCerebrasModel({ apiKey: "k", fetch: replay("vendor-error").fetch }).complete(req)) as Error;
    expect([followUpDraftSchema.safeParse(trunc.output).success, err.message, err.message.includes("Halden")])
      .toEqual([false, "Cerebras request failed with status 429", false]);
    expect(await createCerebrasModel({ apiKey: "k", fetch: replay("wrong-shape").fetch }).complete(req))
      .toMatchObject({ output: null, usage: { inputTokens: 1, outputTokens: 1 } });
    const answer = (body: unknown) => createCerebrasModel({ apiKey: "k",
      fetch: async () => ({ ok: true, status: 200, json: async () => body }) }).complete(req);
    const usage = { prompt_tokens: 412, completion_tokens: 58 }, billed = { inputTokens: 412, outputTokens: 58 };
    for (const choices of [undefined, null, [], [{}], [{ message: { content: 7 } }], "x"])
      expect(await answer({ id: 7, choices, usage })).toEqual({ output: null, usage: billed, model: CEREBRAS_DEFAULT_MODEL });
    for (const bad of [undefined, {}, { ...usage, completion_tokens: -1 }])
      await expect(answer({ choices: [{ message: { content: "{}" } }], usage: bad })).rejects.toThrow("unexpected shape");
    let seen: AbortSignal | undefined;
    const hang: FetchLike = (_u, init) => { seen = init.signal; return new Promise(() => undefined); };
    const ac = new AbortController(), pending = createCerebrasModel({ apiKey: "k", fetch: hang }).complete(req, ac.signal);
    ac.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect(seen).toBe(ac.signal);
    await expect(createCerebrasModel({ apiKey: "k", fetch: hang }).complete(req, ac.signal)).rejects.toThrow("deadline");
    const unhandled: unknown[] = [], on = (r: unknown) => { unhandled.push(r); };
    process.on("unhandledRejection", on);
    try {
      await expect(createCerebrasModel({ apiKey: "k", fetch: () => Promise.reject(new Error("aborted by transport")) })
        .complete(req, ac.signal)).rejects.toThrow("deadline");
      await new Promise((r) => setTimeout(r, 20)); expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", on); }
  });

  it.each([
    ["missing key", { apiKey: "" }, /API key/], ["plain http", { apiKey: "k", baseUrl: "http://api.cerebras.ai/v1" }, /https/],
    ["deepseek host", { apiKey: "k", baseUrl: "https://api.deepseek.com" }, /must be on api\.cerebras\.ai/],
    ["lookalike host", { apiKey: "k", baseUrl: "https://api.cerebras.ai.evil.example/v1" }, /must be on api\.cerebras\.ai/],
    ["host in path", { apiKey: "k", baseUrl: "https://evil.example/api.cerebras.ai" }, /must be on api\.cerebras\.ai/],
    ["invalid url", { apiKey: "k", baseUrl: "not a url" }, /must be on api\.cerebras\.ai/],
  ])("refuses %s", (_l, opts, re) => expect(() => createCerebrasModel({ ...opts, fetch: replay("cerebras-ok").fetch })).toThrow(re));

  it("DeepSeek posts JSON mode with schema in system text and hides vendor error bodies", async () => {
    const { fetch, sent } = replay("deepseek-ok"), model = createDeepSeekModel({ apiKey: "test-key", fetch });
    expect(model).toMatchObject({ lane: "no_personal_data", model: DEEPSEEK_DEFAULT_MODEL });
    expect(await model.complete(req)).toEqual({
      output: { subject: "Opening hours", body: "We are open nine to five on weekdays." },
      usage: { inputTokens: 233, outputTokens: 41 }, model: DEEPSEEK_DEFAULT_MODEL,
      providerRequestId: "a8e3c1d2-7b40-4c55-9f0e-2d6b1a9c3e11",
    });
    const sys = (sent[0]!.body.messages as { content: string }[])[0]!.content;
    const dsErr = (await rejected(createDeepSeekModel({ apiKey: "k", fetch: replay("vendor-error").fetch }).complete(req))) as Error;
    expect([sent[0]!.url, sent[0]!.headers.authorization, "max_completion_tokens" in sent[0]!.body, "reasoning_effort" in sent[0]!.body,
      sys.startsWith(req.system) && sys.includes("JSON Schema") && sys.includes('"subject"'), dsErr.message])
      .toEqual(["https://api.deepseek.com/chat/completions", "Bearer test-key", false, false, true,
        "DeepSeek request failed with status 429"]);
    expect(sent[0]!.body).toMatchObject({ max_tokens: 600, response_format: { type: "json_object" } });
  });
});

describe("worst case of the complete request (G-15, G-17)", () => {
  const facts = { name: "Halden Rowe", description: "x", services: "x", timeZone: "UTC", hours: "x", tone: "x", policies: "x" };
  const wide = (t: string): TextModelRequest => ({ ...req, system: `Say "hi". ${t}`, input: { note: t.repeat(400) } });
  const requests: [string, TextModelRequest][] = [
    ["a plain request", req], ["quotes and backslashes", wide('"\\')], ["four-byte text", wide("\u{1F33F}")],
    ["a lone surrogate", wide("\ud800")], ["a wording suggestion", suggestionRequest(facts as never, "review_request", "email")],
  ];
  const adapters = [["Cerebras", createCerebrasModel], ["Cerebras without reasoning", (c: { apiKey: string; fetch: FetchLike }) =>
    createCerebrasModel({ ...c, model: "qwen-3.8-27b" })], ["DeepSeek", createDeepSeekModel]] as const;

  it.each(adapters)("%s measures the exact body it sends, schema included", async (_name, create) => {
    for (const [label, r] of requests) {
      let body = "";
      const model = create({ apiKey: "k", fetch: async (_url, init) => (body = init.body, { ok: false, status: 500, json: async () => ({}) }) });
      await rejected(model.complete(r));
      expect([label, model.requestBytes(r)]).toEqual([label, Buffer.byteLength(body, "utf8")]);
      expect(body).toContain("https://json-schema.org/");
      const price = { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 1_000_000 };
      expect(worstCase({ [model.model]: price }, model, r)).toEqual({ inputTokens: Buffer.byteLength(body, "utf8") + PROVIDER_FRAMING_TOKENS,
        outputTokens: r.maxOutputTokens, costMicros: Buffer.byteLength(body, "utf8") + PROVIDER_FRAMING_TOKENS + r.maxOutputTokens });
    }
  });

  it("reserves at least what every recorded answer bills", async () => {
    for (const [name, create] of [["cerebras-ok", createCerebrasModel], ["cerebras-truncated", createCerebrasModel],
      ["deepseek-ok", createDeepSeekModel]] as const) {
      const model = create({ apiKey: "k", fetch: replay(name).fetch }), { usage } = await model.complete(req);
      const worst = worstCase(VENDOR_MODEL_PRICES, model, req);
      expect([name, worst.inputTokens >= usage.inputTokens, worst.costMicros >= priceUsage(VENDOR_MODEL_PRICES, model.model, usage)])
        .toEqual([name, true, true]);
    }
  });

  it("covers the framing a provider bills on top of a body where every byte is a token", async () => {
    const { body: answer } = JSON.parse(readFileSync(fileURLToPath(
      new URL("./fixtures/model/cerebras-ok.json", import.meta.url)), "utf8")) as { body: Record<string, unknown> };
    const model = createCerebrasModel({ apiKey: "k", fetch: async (_url, init) => ({ ok: true, status: 200, json: async () =>
      ({ ...answer, usage: { prompt_tokens: Buffer.byteLength(init.body, "utf8") + 200, completion_tokens: 600 } }) }) });
    const { usage } = await model.complete(req), worst = worstCase(VENDOR_MODEL_PRICES, model, req);
    expect(usage.inputTokens).toBe(model.requestBytes(req) + 200);
    expect(worst.inputTokens).toBeGreaterThanOrEqual(usage.inputTokens);
    expect(worst.costMicros).toBeGreaterThanOrEqual(priceUsage(VENDOR_MODEL_PRICES, model.model, usage));
  });

  it("the follow-up port measures the request of its own text model", () => {
    const text = createCerebrasModel({ apiKey: "k", fetch: replay("cerebras-ok").fetch }), fu = createFollowUpModel(text);
    const r = fu.request({ customerName: "K" } as never);
    expect(fu.requestBytes(r)).toBe(text.requestBytes(r));
  });
});

describe("lanes (G-18)", () => {
  it("enforces lanes, prices defaults/worst-case and aborts fakes", async () => {
    for (const k of AGENT_KINDS) expect(AGENT_KIND_LANES[k]).toBe("personal_data");
    for (const id of [CEREBRAS_DEFAULT_MODEL, DEEPSEEK_DEFAULT_MODEL, "fake-follow-up"]) expect(VENDOR_MODEL_PRICES[id]).toBeDefined();
    const { fetch } = replay("cerebras-ok");
    expect([modelForLane("personal_data", { provider: "fake" }).model,
      modelForLane("personal_data", { provider: "cerebras", apiKey: "k", fetch }).model,
      modelForLane("no_personal_data", { provider: "deepseek", apiKey: "k", fetch, model: "deepseek-reasoner" }).model])
      .toEqual(["fake-follow-up", CEREBRAS_DEFAULT_MODEL, "deepseek-reasoner"]);
    // @ts-expect-error DeepSeek is not a personal-data provider.
    expect(() => modelForLane("personal_data", { provider: "deepseek", apiKey: "k", fetch })).toThrow(ValidationFailed);
    // @ts-expect-error Cerebras is not a no-personal-data provider.
    expect(() => modelForLane("no_personal_data", { provider: "cerebras", apiKey: "k", fetch })).toThrow(ValidationFailed);
    const prices = { "fake-follow-up": { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 2_000_000 } };
    const small: TextModelRequest = { ...req, system: "abc", input: "é", maxOutputTokens: 10 };
    const fake = createFakeTextModel("personal_data", () => ({ ok: true })), ac = new AbortController();
    expect(worstCase(prices, fake, small)).toEqual({ inputTokens: 7 + PROVIDER_FRAMING_TOKENS, outputTokens: 10, costMicros: 283 });
    expect(() => worstCase({}, fake, small)).toThrow(ValidationFailed);
    for (const size of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, undefined as never, "7" as never])
      expect(() => worstCase(prices, { ...fake, requestBytes: () => size }, small), String(size)).toThrow(ValidationFailed);
    expect(await fake.complete(req)).toMatchObject({ output: { ok: true }, usage: { inputTokens: 120, outputTokens: 60 } });
    ac.abort(new Error("stop"));
    await expect(fake.complete(req, ac.signal)).rejects.toThrow("stop");
  });
});
