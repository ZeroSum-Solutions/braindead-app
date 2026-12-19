// IM-17: FAL queue adapter. Key goes only to queue.fal.run; result files fetch without credentials.
// TODO verify: details below marked TODO verify are from FAL queue docs/memory, not live-checked (2026-10-24).
import type { ImagePreset } from "@zs/contracts";
import {
  ImageAdapterRefused, ImageOutcomeUnknown,
  type ImageWorkflowPort, type LookupResult, type PresetInput, type PresetOutput,
} from "../port.js";
import {
  buildVendorOutput, dataUri, downloadFile, fetchSafe, isObject, pollUntilDone, readJsonObject,
  studioPrompt, validateVendorOptions, workflowHash, type VendorAdapterOptions,
} from "./shared.js";

export type FalAdapterConfig = VendorAdapterOptions;
const QUEUE_HOST = "queue.fal.run";
const QUEUE_HOSTS: ReadonlySet<string> = new Set([QUEUE_HOST]);
/** TODO verify: FAL media CDN hosts (never receive the API key). */
const MEDIA_HOSTS: ReadonlySet<string> = new Set(["fal.media", "v2.fal.media", "v3.fal.media", "v3b.fal.media"]);
export const FAL_HOSTS: ReadonlySet<string> = new Set([...QUEUE_HOSTS, ...MEDIA_HOSTS]);

// TODO verify: model IDs and input fields against FAL model pages (listed unverified in allowlist.ts, IM-19).
const BIREFNET = "fal-ai/birefnet/v2", FLUX_SCHNELL = "fal-ai/flux/schnell", ESRGAN = "fal-ai/esrgan";
const MODELS: Readonly<Record<ImagePreset, string>> = {
  background_remove: BIREFNET, studio_background_swap: `${BIREFNET}+${FLUX_SCHNELL}`, upscale_2k: ESRGAN,
};
const UPSCALE_LONG_SIDE = 2048;
/** TODO verify: `scale` range accepted by fal-ai/esrgan. */
const UPSCALE_MAX_SCALE = 8;

const SHAPES = {
  matte: { model: BIREFNET, input: { image_url: "$source", output_format: "png" } },
  background: {
    model: FLUX_SCHNELL,
    input: {
      prompt: "$prompt", image_size: { width: "$width", height: "$height" },
      num_images: 1, output_format: "png", enable_safety_checker: true,
    },
  },
  upscale: { model: ESRGAN, input: { image_url: "$source", scale: "$scale", model: "RealESRGAN_x4plus", output_format: "png" } },
} as const;
const PRESET_SHAPES: Readonly<Record<ImagePreset, readonly (keyof typeof SHAPES)[]>> = {
  background_remove: ["matte"], studio_background_swap: ["matte", "background"], upscale_2k: ["upscale"],
};
const PRESET_CODES: Readonly<Record<ImagePreset, string>> = {
  background_remove: "rm", studio_background_swap: "sw", upscale_2k: "up",
};

interface Step { readonly role: keyof typeof SHAPES; readonly model: string; readonly body: Record<string, unknown> }
interface Job {
  readonly step: Step; readonly requestId: string;
  readonly statusUrl: string; readonly responseUrl: string; done: boolean;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;
const jobIdFor = (preset: ImagePreset, ids: readonly string[]) => `fal:${PRESET_CODES[preset]}:${ids.join(".")}`;
function parseJobId(providerJobId: string): { code: string; ids: string[] } | null {
  const m = /^fal:([a-z]{2}):([A-Za-z0-9_.-]+)$/.exec(providerJobId);
  const ids = m ? m[2]!.split(".") : [];
  return m && ids.every((id) => REQUEST_ID.test(id)) ? { code: m[1]!, ids } : null;
}

/** TODO verify: queue request paths use owner/name without the model subpath. */
const appOf = (model: string) => model.split("/").slice(0, 2).join("/");
const statusUrlFor = (model: string, id: string) => `https://${QUEUE_HOST}/${appOf(model)}/requests/${id}/status`;
const responseUrlFor = (model: string, id: string) => `https://${QUEUE_HOST}/${appOf(model)}/requests/${id}`;

function stepsFor(input: PresetInput): Step[] {
  const image_url = dataUri(input.source.bytes, input.source.contentType);
  return PRESET_SHAPES[input.preset].map((role): Step => {
    if (role === "matte") return { role, model: BIREFNET, body: { ...SHAPES.matte.input, image_url } };
    if (role === "background") {
      // TODO verify: FLUX schnell size limits (refused sizes are 4xx; rounded sizes are fitted by buildMatteOutput).
      return {
        role, model: FLUX_SCHNELL,
        body: {
          ...SHAPES.background.input, prompt: studioPrompt(input),
          image_size: { width: input.source.width, height: input.source.height },
        },
      };
    }
    const long = Math.max(input.source.width, input.source.height);
    const scale = Math.min(UPSCALE_MAX_SCALE, Math.max(1, Math.round((UPSCALE_LONG_SIDE / long) * 1000) / 1000));
    return { role, model: ESRGAN, body: { ...SHAPES.upscale.input, image_url, scale } };
  });
}

export function createFalImageWorkflowPort(config: FalAdapterConfig): ImageWorkflowPort {
  const { pollIntervalMs, timeoutMs, requestTimeoutMs } = validateVendorOptions("FAL", config);
  const queue = (url: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = { Authorization: `Key ${config.apiKey}`, accept: "application/json" };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    return fetchSafe(config.fetch, QUEUE_HOSTS, url, { ...init, headers }, requestTimeoutMs);
  };

  /** TODO verify: FAL has no idempotency key we know of; unknown outcomes are never resent. */
  async function submit(step: Step, providerJobId: string | null): Promise<Job> {
    const res = await queue(`https://${QUEUE_HOST}/${step.model}`, { method: "POST", body: JSON.stringify(step.body) });
    if (!res || res.status >= 500) throw new ImageOutcomeUnknown(providerJobId, "The FAL submit's answer is unknown");
    if (res.status < 200 || res.status >= 300) throw new ImageAdapterRefused(`FAL refused the job (HTTP ${res.status})`);
    const body = await readJsonObject(res), requestId = body?.request_id;
    if (typeof requestId !== "string" || !REQUEST_ID.test(requestId))
      throw new ImageOutcomeUnknown(providerJobId, "FAL named no request ID");
    return {
      step, requestId, done: false,
      statusUrl: typeof body?.status_url === "string" ? body.status_url : statusUrlFor(step.model, requestId),
      responseUrl: typeof body?.response_url === "string" ? body.response_url : responseUrlFor(step.model, requestId),
    };
  }

  async function completed(job: Job, providerJobId: string): Promise<boolean> {
    const res = await queue(job.statusUrl);
    if (!res || res.status < 200 || res.status >= 300) throw new ImageOutcomeUnknown(providerJobId, "The FAL status is unknown");
    const status = (await readJsonObject(res))?.status;
    if (status === "COMPLETED") return true;
    // TODO verify: FAL documents only IN_QUEUE/IN_PROGRESS/COMPLETED; failure words treated as definite failure.
    if (status === "ERROR" || status === "FAILED" || status === "CANCELLED")
      throw new ImageAdapterRefused("FAL reports the job failed");
    return false;
  }

  /** TODO verify: BiRefNet/ESRGAN return `{image:{url}}`, FLUX schnell returns `{images:[{url}]}`. */
  async function fileOf(job: Job, providerJobId: string): Promise<Uint8Array> {
    const res = await queue(job.responseUrl);
    if (!res) throw new ImageOutcomeUnknown(providerJobId, "The FAL result is unknown");
    const errorType = res.headers.get("x-fal-error-type"), body = await readJsonObject(res);
    if (errorType || body?.error_type !== undefined || (res.status >= 400 && res.status < 500))
      throw new ImageAdapterRefused(`FAL reports the job failed (HTTP ${res.status})`);
    if (res.status < 200 || res.status >= 300) throw new ImageOutcomeUnknown(providerJobId, "The FAL result is unknown");
    if (!body) throw new ImageAdapterRefused("The FAL result is unreadable");
    const entry = job.step.role === "background" ? (Array.isArray(body.images) ? body.images[0] : undefined) : body.image;
    const url = isObject(entry) ? entry.url : undefined;
    if (typeof url !== "string") throw new ImageAdapterRefused("The FAL result names no file");
    return (await downloadFile(config.fetch, MEDIA_HOSTS, url, requestTimeoutMs, "FAL", { jobId: providerJobId }))!;
  }

  async function finish(input: PresetInput, jobs: readonly Job[], providerJobId: string): Promise<PresetOutput> {
    const files = new Map<string, Uint8Array>();
    for (const job of jobs) files.set(job.step.role, await fileOf(job, providerJobId));
    const prov = {
      adapter: "fal" as const, modelId: MODELS[input.preset],
      workflowHash: workflowHash("fal", input.preset, PRESET_SHAPES[input.preset].map((r) => SHAPES[r])),
      promptText: studioPrompt(input), providerJobId, vendorCostMicros: config.vendorCostMicros[input.preset],
    };
    const primary = files.get(input.preset === "upscale_2k" ? "upscale" : "matte")!;
    return buildVendorOutput(input, primary, files.get("background") ?? null, prov);
  }

  return {
    adapter: "fal",
    modelId: (preset) => MODELS[preset],
    async runPreset(input) {
      const jobs: Job[] = [];
      for (const step of stepsFor(input))
        jobs.push(await submit(step, jobs.length ? jobIdFor(input.preset, jobs.map((j) => j.requestId)) : null));
      const providerJobId = jobIdFor(input.preset, jobs.map((j) => j.requestId));
      return pollUntilDone(config.clock, config.sleep, timeoutMs, pollIntervalMs, providerJobId, "FAL job", async () => {
        for (const job of jobs) if (!job.done) job.done = await completed(job, providerJobId);
        return jobs.every((j) => j.done) ? finish(input, jobs, providerJobId) : null;
      });
    },
    async lookup(providerJobId, input): Promise<LookupResult> {
      const parsed = parseJobId(providerJobId), roles = PRESET_SHAPES[input.preset];
      if (!parsed || parsed.code !== PRESET_CODES[input.preset] || parsed.ids.length !== roles.length)
        return { state: "pending" };
      const jobs: Job[] = roles.map((role, i) => {
        const model = SHAPES[role].model, requestId = parsed.ids[i]!;
        return {
          step: { role, model, body: {} }, requestId, done: false,
          statusUrl: statusUrlFor(model, requestId), responseUrl: responseUrlFor(model, requestId),
        };
      });
      try {
        for (const job of jobs) if (!(await completed(job, providerJobId))) return { state: "pending" };
        return { state: "done", output: await finish(input, jobs, providerJobId) };
      } catch (error) {
        if (error instanceof ImageAdapterRefused) return { state: "failed" };
        if (error instanceof ImageOutcomeUnknown) return { state: "pending" };
        throw error;
      }
    },
  };
}
