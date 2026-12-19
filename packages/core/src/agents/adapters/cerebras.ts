// G-18: personal-data lane on Cerebras (prepaid, US); host-pinned so customer data never leaves.
import { createChatCompletionsModel, jsonSchemaMode, type VendorModelConfig } from "./chat-completions.js";
import type { TextModel } from "../model.js";

export const CEREBRAS_BASE_URL = "https://api.cerebras.ai/v1";
export const CEREBRAS_DEFAULT_MODEL = "gpt-oss-120b";
export type CerebrasConfig = VendorModelConfig;

export function createCerebrasModel(config: CerebrasConfig): TextModel<"personal_data"> {
  const model = config.model ?? CEREBRAS_DEFAULT_MODEL;
  // gpt-oss reasoning counts against max_completion_tokens; low effort prevents 600-token truncation.
  const extraBody = model.startsWith("gpt-oss-") ? { reasoning_effort: "low" } : undefined;
  return createChatCompletionsModel({
    lane: "personal_data", vendor: "Cerebras", allowedHost: "api.cerebras.ai",
    baseUrl: config.baseUrl ?? CEREBRAS_BASE_URL, apiKey: config.apiKey, model, fetch: config.fetch,
    maxTokensParameter: "max_completion_tokens", jsonMode: jsonSchemaMode(true),
    ...(extraBody ? { extraBody } : {}),
  });
}
