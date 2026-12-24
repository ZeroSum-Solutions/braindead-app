// Shared OpenAI-style chat-completions adapter & vendor lanes (agents.md G-18). Errors never echo vendor body.
import type { AgentLane } from "@zs/contracts";
import { z } from "zod";
import { tryJson } from "../../common.js";
import { abortable, type TextModel, type TextModelRequest, type TextModelResult } from "../model.js";

export type FetchLike = (url: string, init: {
  method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
export interface VendorModelConfig {
  readonly apiKey: string; readonly fetch: FetchLike; readonly model?: string; readonly baseUrl?: string;
}
export type CerebrasConfig = VendorModelConfig;
export type DeepSeekConfig = VendorModelConfig;
export interface ChatCompletionsConfig<L extends AgentLane> {
  readonly lane: L; readonly vendor: string; readonly baseUrl: string; readonly apiKey: string;
  readonly model: string; readonly fetch: FetchLike;
  readonly maxTokensParameter: "max_completion_tokens" | "max_tokens";
  readonly jsonMode: (req: TextModelRequest) => { readonly responseFormat: unknown; readonly system: string };
  readonly allowedHost?: string; readonly extraBody?: Readonly<Record<string, string>>;
}
/** Only the bill must be readable: an answer whose text is unusable was still paid for (G-22). */
const completionSchema = z.object({
  id: z.string().optional().catch(undefined),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).catch([]),
  usage: z.object({ prompt_tokens: z.number().int().min(0), completion_tokens: z.number().int().min(0) }),
});
const closeObjects = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(closeObjects);
  if (node === null || typeof node !== "object") return node;
  const out = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, closeObjects(v)]));
  if (out.type === "object" && out.properties && typeof out.properties === "object")
    Object.assign(out, { additionalProperties: false, required: Object.keys(out.properties) });
  return out;
};
export const jsonSchemaMode = (strict: boolean) => (req: TextModelRequest) => {
  try {
    const raw = z.toJSONSchema(req.schema, { io: "input", unrepresentable: "any" });
    return strict
      ? { system: req.system, responseFormat: { type: "json_schema", json_schema: { name: "answer", strict: true, schema: closeObjects(raw) } } }
      : { system: `${req.system} Reply with one JSON object that matches this JSON Schema: ${JSON.stringify(raw)}`,
          responseFormat: { type: "json_object" } };
  } catch {
    return { system: strict ? req.system : `${req.system} Reply with one JSON object.`, responseFormat: { type: "json_object" } };
  }
};
export function createChatCompletionsModel<L extends AgentLane>(cfg: ChatCompletionsConfig<L>): TextModel<L> {
  if (cfg.allowedHost) {
    let host = "";
    try { host = new URL(cfg.baseUrl).hostname; } catch { /* refused below */ }
    if (host !== cfg.allowedHost) throw new Error(`${cfg.vendor}: the base URL must be on ${cfg.allowedHost}`);
  }
  if (!cfg.apiKey) throw new Error(`${cfg.vendor}: an API key is required`);
  if (!cfg.baseUrl.startsWith("https://")) throw new Error(`${cfg.vendor}: the base URL must be https`);
  // G-17: the one place a body is built, so what is reserved is what is sent.
  const bodyFor = (req: TextModelRequest) => {
    const mode = cfg.jsonMode(req);
    return JSON.stringify({
      ...cfg.extraBody, model: cfg.model,
      messages: [{ role: "system", content: mode.system }, { role: "user", content: JSON.stringify(req.input) }],
      [cfg.maxTokensParameter]: req.maxOutputTokens, temperature: 0.2, stream: false, response_format: mode.responseFormat,
    });
  };
  return {
    lane: cfg.lane, model: cfg.model,
    requestBytes: (req) => Buffer.byteLength(bodyFor(req), "utf8"),
    async complete(req, signal): Promise<TextModelResult> {
      const body = bodyFor(req);
      const res = await abortable(cfg.fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json" },
        body, ...(signal ? { signal } : {}),
      }), signal);
      if (!res.ok) throw new Error(`${cfg.vendor} request failed with status ${res.status}`);
      const parsed = completionSchema.safeParse(await abortable(res.json(), signal));
      if (!parsed.success) throw new Error(`${cfg.vendor} answered in an unexpected shape`);
      const { id, choices, usage } = parsed.data, raw = choices[0]?.message.content ?? null;
      const json = raw === null ? null : tryJson(raw);
      return { output: json === null ? null : json.ok ? json.value : raw,
        usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens },
        model: cfg.model, ...(id ? { providerRequestId: id } : {}) };
    },
  };
}
export const CEREBRAS_BASE_URL = "https://api.cerebras.ai/v1", CEREBRAS_DEFAULT_MODEL = "gpt-oss-120b";
export const DEEPSEEK_BASE_URL = "https://api.deepseek.com", DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";
/** G-18: personal-data lane on Cerebras (prepaid, US); host-pinned so customer data never leaves. */
export function createCerebrasModel(config: CerebrasConfig): TextModel<"personal_data"> {
  const model = config.model ?? CEREBRAS_DEFAULT_MODEL;
  // gpt-oss reasoning counts against max_completion_tokens; low effort prevents 600-token truncation.
  return createChatCompletionsModel({
    lane: "personal_data", vendor: "Cerebras", allowedHost: "api.cerebras.ai",
    baseUrl: config.baseUrl ?? CEREBRAS_BASE_URL, apiKey: config.apiKey, model, fetch: config.fetch,
    maxTokensParameter: "max_completion_tokens", jsonMode: jsonSchemaMode(true),
    ...(model.startsWith("gpt-oss-") ? { extraBody: { reasoning_effort: "low" } } : {}),
  });
}
/** G-18: no-personal-data lane on DeepSeek Flash (never for personal data). */
export const createDeepSeekModel = (config: DeepSeekConfig): TextModel<"no_personal_data"> =>
  createChatCompletionsModel({
    lane: "no_personal_data", vendor: "DeepSeek", baseUrl: config.baseUrl ?? DEEPSEEK_BASE_URL,
    apiKey: config.apiKey, model: config.model ?? DEEPSEEK_DEFAULT_MODEL, fetch: config.fetch,
    maxTokensParameter: "max_tokens", jsonMode: jsonSchemaMode(false),
  });
