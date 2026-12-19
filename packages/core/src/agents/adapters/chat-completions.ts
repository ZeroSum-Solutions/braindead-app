// Shared OpenAI-style chat-completions adapter (agents.md G-18). Errors never echo vendor body.
import type { AgentLane } from "@zs/contracts";
import { z } from "zod";
import { abortable, type TextModel, type TextModelRequest, type TextModelResult } from "../model.js";

export type FetchLike = (url: string, init: {
  method: "POST"; headers: Record<string, string>; body: string; signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
export interface VendorModelConfig {
  readonly apiKey: string; readonly fetch: FetchLike; readonly model?: string; readonly baseUrl?: string;
}
export interface ChatCompletionsConfig<L extends AgentLane> {
  readonly lane: L; readonly vendor: string; readonly baseUrl: string; readonly apiKey: string;
  readonly model: string; readonly fetch: FetchLike;
  readonly maxTokensParameter: "max_completion_tokens" | "max_tokens";
  readonly jsonMode: (req: TextModelRequest) => { readonly responseFormat: unknown; readonly system: string };
  readonly allowedHost?: string; readonly extraBody?: Readonly<Record<string, string>>;
}
const completionSchema = z.object({
  id: z.string().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
  usage: z.object({ prompt_tokens: z.number().int().min(0), completion_tokens: z.number().int().min(0) }),
});
const parseContent = (c: string | null): unknown => {
  if (c === null) return null;
  try { return JSON.parse(c); } catch { return c; }
};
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
  return {
    lane: cfg.lane, model: cfg.model,
    async complete(req, signal): Promise<TextModelResult> {
      const mode = cfg.jsonMode(req);
      const body = JSON.stringify({
        ...cfg.extraBody, model: cfg.model,
        messages: [{ role: "system", content: mode.system }, { role: "user", content: JSON.stringify(req.input) }],
        [cfg.maxTokensParameter]: req.maxOutputTokens, temperature: 0.2, stream: false, response_format: mode.responseFormat,
      });
      const res = await abortable(cfg.fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST", headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json" },
        body, ...(signal ? { signal } : {}),
      }), signal);
      if (!res.ok) throw new Error(`${cfg.vendor} request failed with status ${res.status}`);
      const parsed = completionSchema.safeParse(await abortable(res.json(), signal));
      if (!parsed.success) throw new Error(`${cfg.vendor} answered in an unexpected shape`);
      const { id, choices, usage } = parsed.data;
      return { output: parseContent(choices[0]!.message.content),
        usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens },
        model: cfg.model, ...(id ? { providerRequestId: id } : {}) };
    },
  };
}
