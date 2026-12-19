// G-18: no-personal-data lane on DeepSeek Flash (never for personal data).
import { createChatCompletionsModel, jsonSchemaMode, type VendorModelConfig } from "./chat-completions.js";
import type { TextModel } from "../model.js";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";
export type DeepSeekConfig = VendorModelConfig;

export const createDeepSeekModel = (config: DeepSeekConfig): TextModel<"no_personal_data"> =>
  createChatCompletionsModel({
    lane: "no_personal_data", vendor: "DeepSeek",
    baseUrl: config.baseUrl ?? DEEPSEEK_BASE_URL, apiKey: config.apiKey,
    model: config.model ?? DEEPSEEK_DEFAULT_MODEL, fetch: config.fetch,
    maxTokensParameter: "max_tokens", jsonMode: jsonSchemaMode(false),
  });
