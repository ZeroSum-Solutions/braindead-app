// G-17, G-18: real model adapters against recorded vendor-shaped fixtures via injected fetch.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_KINDS, ValidationFailed, followUpDraftSchema } from "@zs/contracts";
import {
  AGENT_KIND_LANES, CEREBRAS_DEFAULT_MODEL, DEEPSEEK_DEFAULT_MODEL, VENDOR_MODEL_PRICES,
  createCerebrasModel, createDeepSeekModel, createFakeTextModel, createFollowUpModel,
  modelForLane, priceUsage, worstCase, type FetchLike, type TextModelRequest,
} from "../src/index.js";
import { createChatCompletionsModel } from "../src/agents/adapters/chat-completions.js";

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
  system: "You write one short follow-up email.",
  input: { customer: "Halden Rowe", note: "Do you have parking?" },
  schema: followUpDraftSchema, maxOutputTokens: 600,
};
const catchErr = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e);

describe("Cerebras & DeepSeek adapters", () => {
  it("Cerebras posts schema-constrained request, prices usage, handles reasoning_effort and extraBody", async () => {
    const { fetch, sent } = replay("cerebras-ok");
    const model = createCerebrasModel({ apiKey: "test-key", fetch });
    expect(model).toMatchObject({ lane: "personal_data", model: CEREBRAS_DEFAULT_MODEL });
    const res = await model.complete(req);
    expect(res).toEqual({
      output: { subject: "Parking at Halden Rowe", body: "Hi Halden, yes, there is free parking behind the building." },
      usage: { inputTokens: 412, outputTokens: 58 }, model: CEREBRAS_DEFAULT_MODEL, providerRequestId: "chatcmpl-cb-4f1c9a7e",
    });
    expect(followUpDraftSchema.safeParse(res.output).success).toBe(true);
    expect(priceUsage(VENDOR_MODEL_PRICES, res.model, res.usage)).toBe(188);
    expect(sent[0]!.url).toBe("https://api.cerebras.ai/v1/chat/completions");
    expect(sent[0]!.headers.authorization).toBe("Bearer test-key");
    expect(sent[0]!.body).toMatchObject({
      model: CEREBRAS_DEFAULT_MODEL, max_completion_tokens: 600, reasoning_effort: "low", stream: false,
      response_format: { type: "json_schema", json_schema: { strict: true } },
      messages: [{ role: "system", content: req.system }, { role: "user", content: JSON.stringify(req.input) }],
    });
    expect(sent[0]!.body).not.toHaveProperty("max_tokens");
    const fmt = sent[0]!.body.response_format as { json_schema: { strict: boolean; schema: object } };
    expect(fmt.json_schema.schema).toMatchObject({ type: "object", additionalProperties: false, required: ["subject", "body"] });

    const oss = replay("cerebras-ok"), other = replay("cerebras-ok"), col = replay("cerebras-ok");
    await createCerebrasModel({ apiKey: "k", fetch: oss.fetch, model: "gpt-oss-120b" }).complete(req);
    await createCerebrasModel({ apiKey: "k", fetch: other.fetch, model: "qwen-3.8-27b" }).complete(req);
    expect(oss.sent[0]!.body.reasoning_effort).toBe("low");
    expect(other.sent[0]!.body).not.toHaveProperty("reasoning_effort");
    await createChatCompletionsModel({
      lane: "personal_data", vendor: "test", baseUrl: "https://api.cerebras.ai/v1", apiKey: "k",
      model: "gpt-oss-120b", fetch: col.fetch, maxTokensParameter: "max_completion_tokens",
      extraBody: {
        model: "other", messages: "x", max_completion_tokens: "9999", temperature: "2",
        stream: "true", response_format: "text", reasoning_effort: "low",
      },
      jsonMode: (r) => ({ responseFormat: { type: "json_object" }, system: r.system }),
    }).complete(req);
    expect(col.sent[0]!.body).toMatchObject({
      model: "gpt-oss-120b", max_completion_tokens: 600, temperature: 0.2,
      stream: false, response_format: { type: "json_object" }, reasoning_effort: "low",
    });
    expect(Array.isArray(col.sent[0]!.body.messages)).toBe(true);

    const fu = createFollowUpModel(createCerebrasModel({ apiKey: "k", fetch: replay("cerebras-ok").fetch }));
    expect(fu).toMatchObject({ lane: "personal_data", model: CEREBRAS_DEFAULT_MODEL });
    const prompt = { businessName: "H", customerName: "K", askedAt: "2026-10-20T10:00:00.000Z", note: "P?", booking: null };
    expect((await fu.draft(prompt as never)).usage).toEqual({ inputTokens: 412, outputTokens: 58 });
  });

  it("handles truncated text, 429 redaction, wrong shape and abort signals safely", async () => {
    const trunc = await createCerebrasModel({ apiKey: "k", fetch: replay("cerebras-truncated").fetch }).complete(req);
    expect(trunc).toMatchObject({ output: '{"subject":"Parking at Hal', usage: { inputTokens: 300, outputTokens: 600 } });
    expect(followUpDraftSchema.safeParse(trunc.output).success).toBe(false);
    const err = await catchErr(createCerebrasModel({ apiKey: "k", fetch: replay("vendor-error").fetch }).complete(req));
    expect(err?.message).toBe("Cerebras request failed with status 429");
    expect(err?.message).not.toContain("Halden");
    await expect(createCerebrasModel({ apiKey: "k", fetch: replay("wrong-shape").fetch }).complete(req))
      .rejects.toThrow("unexpected shape");

    let seen: AbortSignal | undefined;
    const hang: FetchLike = (_u, init) => { seen = init.signal; return new Promise(() => undefined); };
    const ac = new AbortController();
    const pending = createCerebrasModel({ apiKey: "k", fetch: hang }).complete(req, ac.signal);
    ac.abort(new Error("deadline"));
    await expect(pending).rejects.toThrow("deadline");
    expect(seen).toBe(ac.signal);
    await expect(createCerebrasModel({ apiKey: "k", fetch: hang }).complete(req, ac.signal)).rejects.toThrow("deadline");
    const unhandled: unknown[] = [], on = (r: unknown) => { unhandled.push(r); };
    process.on("unhandledRejection", on);
    try {
      const fail: FetchLike = () => Promise.reject(new Error("aborted by transport"));
      await expect(createCerebrasModel({ apiKey: "k", fetch: fail }).complete(req, ac.signal)).rejects.toThrow("deadline");
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", on); }
  });

  it.each([
    ["missing key", { apiKey: "" }, /API key/],
    ["plain http", { apiKey: "k", baseUrl: "http://api.cerebras.ai/v1" }, /https/],
    ["deepseek host", { apiKey: "k", baseUrl: "https://api.deepseek.com" }, /must be on api\.cerebras\.ai/],
    ["lookalike host", { apiKey: "k", baseUrl: "https://api.cerebras.ai.evil.example/v1" }, /must be on api\.cerebras\.ai/],
    ["host in path", { apiKey: "k", baseUrl: "https://evil.example/api.cerebras.ai" }, /must be on api\.cerebras\.ai/],
    ["invalid url", { apiKey: "k", baseUrl: "not a url" }, /must be on api\.cerebras\.ai/],
  ])("refuses %s", (_l, opts, re) => {
    expect(() => createCerebrasModel({ ...opts, fetch: replay("cerebras-ok").fetch })).toThrow(re);
  });

  it("DeepSeek posts JSON mode with schema in system text and hides vendor error bodies", async () => {
    const { fetch, sent } = replay("deepseek-ok");
    const model = createDeepSeekModel({ apiKey: "test-key", fetch });
    expect(model).toMatchObject({ lane: "no_personal_data", model: DEEPSEEK_DEFAULT_MODEL });
    expect(await model.complete(req)).toEqual({
      output: { subject: "Opening hours", body: "We are open nine to five on weekdays." },
      usage: { inputTokens: 233, outputTokens: 41 }, model: DEEPSEEK_DEFAULT_MODEL,
      providerRequestId: "a8e3c1d2-7b40-4c55-9f0e-2d6b1a9c3e11",
    });
    expect([sent[0]!.url, sent[0]!.headers.authorization])
      .toEqual(["https://api.deepseek.com/chat/completions", "Bearer test-key"]);
    expect(sent[0]!.body).toMatchObject({ max_tokens: 600, response_format: { type: "json_object" } });
    expect(sent[0]!.body).not.toHaveProperty("max_completion_tokens");
    expect(sent[0]!.body).not.toHaveProperty("reasoning_effort");
    const sys = (sent[0]!.body.messages as { content: string }[])[0]!.content;
    expect(sys.startsWith(req.system) && sys.includes("JSON Schema") && sys.includes('"subject"')).toBe(true);
    const err = await catchErr(createDeepSeekModel({ apiKey: "k", fetch: replay("vendor-error").fetch }).complete(req));
    expect(err?.message).toBe("DeepSeek request failed with status 429");
  });
});

describe("lanes (G-18)", () => {
  it("enforces lanes, prices defaults/worst-case and aborts fakes", async () => {
    for (const k of AGENT_KINDS) expect(AGENT_KIND_LANES[k]).toBe("personal_data");
    for (const id of [CEREBRAS_DEFAULT_MODEL, DEEPSEEK_DEFAULT_MODEL, "fake-follow-up"]) {
      expect(VENDOR_MODEL_PRICES[id]).toBeDefined();
    }
    const { fetch } = replay("cerebras-ok");
    expect(modelForLane("personal_data", { provider: "fake" })).toMatchObject({ model: "fake-follow-up" });
    expect(modelForLane("personal_data", { provider: "cerebras", apiKey: "k", fetch }))
      .toMatchObject({ model: CEREBRAS_DEFAULT_MODEL });
    expect(modelForLane("no_personal_data", { provider: "deepseek", apiKey: "k", fetch, model: "deepseek-reasoner" }).model)
      .toBe("deepseek-reasoner");
    // @ts-expect-error DeepSeek is not a personal-data provider.
    expect(() => modelForLane("personal_data", { provider: "deepseek", apiKey: "k", fetch })).toThrow(ValidationFailed);
    // @ts-expect-error Cerebras is not a no-personal-data provider.
    expect(() => modelForLane("no_personal_data", { provider: "cerebras", apiKey: "k", fetch })).toThrow(ValidationFailed);

    const prices = { "fake-follow-up": { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 2_000_000 } };
    const small: TextModelRequest = { ...req, system: "abc", input: "é", maxOutputTokens: 10 };
    expect(worstCase(prices, "fake-follow-up", small)).toEqual({ inputTokens: 71, outputTokens: 10, costMicros: 91 });
    expect(() => worstCase({}, "fake-follow-up", small)).toThrow(ValidationFailed);
    const fake = createFakeTextModel("personal_data", () => ({ ok: true }));
    expect(await fake.complete(req)).toMatchObject({ output: { ok: true }, usage: { inputTokens: 120, outputTokens: 60 } });
    const ac = new AbortController();
    ac.abort(new Error("stop"));
    await expect(fake.complete(req, ac.signal)).rejects.toThrow("stop");
  });
});
