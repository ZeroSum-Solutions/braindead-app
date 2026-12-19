// Model lanes (agents.md G-18). Personal data stays on Cerebras/fake; never DeepSeek.
import { ValidationFailed, type AgentKind, type AgentLane } from "@zs/contracts";
import { CEREBRAS_DEFAULT_MODEL, createCerebrasModel } from "./adapters/cerebras.js";
import { DEEPSEEK_DEFAULT_MODEL, createDeepSeekModel } from "./adapters/deepseek.js";
import type { FetchLike } from "./adapters/chat-completions.js";
import { FAKE_MODEL_PRICES, priceFor, type ModelPrices } from "./cost.js";
import { createFakeTextModel, type TextModel, type TextModelRequest } from "./model.js";

function fakeTemplateWording(req: TextModelRequest) {
  const input = (req.input ?? {}) as { channel?: unknown; variables?: unknown };
  const names = Array.isArray(input.variables) ? input.variables.filter((n): n is string => typeof n === "string") : [];
  return { subject: input.channel === "sms" ? null : "A note from us", body: ["Hello.", ...names.map((n) => `{${n}}`)].join(" ") };
}

export const AGENT_KIND_LANES: Readonly<Record<AgentKind, AgentLane>> = Object.freeze({
  inquiry_followup: "personal_data", appointment_reminder: "personal_data", review_request: "personal_data",
  document_intake: "personal_data", voice_receptionist: "personal_data",
});
export const VENDOR_MODEL_PRICES: ModelPrices = Object.freeze({
  ...FAKE_MODEL_PRICES,
  [CEREBRAS_DEFAULT_MODEL]: Object.freeze({ inputMicrosPerMillionTokens: 350_000, outputMicrosPerMillionTokens: 750_000 }),
  [DEEPSEEK_DEFAULT_MODEL]: Object.freeze({ inputMicrosPerMillionTokens: 280_000, outputMicrosPerMillionTokens: 420_000 }),
});

type ProviderOpts = { readonly apiKey: string; readonly fetch: FetchLike; readonly model?: string };
export type PersonalDataSource = { readonly provider: "fake" } | ({ readonly provider: "cerebras" } & ProviderOpts);
export type NoPersonalDataSource = { readonly provider: "fake" } | ({ readonly provider: "deepseek" } & ProviderOpts);

export function modelForLane(lane: "personal_data", source: PersonalDataSource): TextModel<"personal_data">;
export function modelForLane(lane: "no_personal_data", source: NoPersonalDataSource): TextModel<"no_personal_data">;
export function modelForLane(lane: AgentLane, source: { readonly provider: string }): TextModel {
  const real = source as { provider: string } & ProviderOpts;
  const opts = { apiKey: real.apiKey, fetch: real.fetch, ...(real.model ? { model: real.model } : {}) };
  if (source.provider === "fake")
    return lane === "personal_data" ? createFakeTextModel(lane) : createFakeTextModel(lane, fakeTemplateWording);
  if (lane === "personal_data" && source.provider === "cerebras") return createCerebrasModel(opts);
  if (lane === "no_personal_data" && source.provider === "deepseek") return createDeepSeekModel(opts);
  throw new ValidationFailed(`The ${lane === "personal_data" ? "personal-data" : "no-personal-data"} lane cannot use ${source.provider}`);
}

export function assertKindModel(kind: AgentKind, model: { readonly lane: AgentLane; readonly model: string }, prices: ModelPrices): void {
  const lane = AGENT_KIND_LANES[kind];
  if (model.lane !== lane) throw new ValidationFailed(`The ${kind} agent needs a ${lane} model, not a ${model.lane} one`);
  priceFor(prices, model.model);
}
