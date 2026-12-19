// IM-17: Kie.ai task adapter. Key goes only to API/upload hosts; result files fetch without credentials.
// TODO verify: docs.kie.ai unreachable at build (2026-10-24); details marked TODO verify follow summaries.
import type { ImagePreset } from "@zs/contracts";
import { decodePng, readImageInfo } from "../png.js";
import { ImageAdapterRefused, ImageOutcomeUnknown, type ImageWorkflowPort, type LookupResult, type PresetInput } from "../port.js";
import {
  buildVendorOutput, checkHostUrl, dataUri, downloadFile, fetchSafe, isObject, pollUntilDone,
  readJsonObject, studioPrompt, validateVendorOptions, workflowHash, type VendorAdapterOptions,
} from "./shared.js";

export type KieAdapterConfig = VendorAdapterOptions;
/** TODO verify: api.kie.ai confirmed by summaries; upload and tempfile hosts unconfirmed. */
const KIE_API_HOST = "api.kie.ai";
const KIE_UPLOAD_HOST = "kieai.redpandaai.co"; // TODO verify: base64 upload host.
export const KIE_HOSTS: ReadonlySet<string> = new Set([
  KIE_API_HOST, KIE_UPLOAD_HOST,
  "tempfile.redpandaai.co", // TODO verify: uploaded file host.
  "tempfile.aiquickdraw.com", // TODO verify: task result host.
]);

const CREATE_TASK = `https://${KIE_API_HOST}/api/v1/jobs/createTask`;
const RECORD_INFO = `https://${KIE_API_HOST}/api/v1/jobs/recordInfo`;
const UPLOAD_BASE64 = `https://${KIE_UPLOAD_HOST}/api/file-base64-upload`; // TODO verify: upload path.

/** TODO verify: model IDs on Kie market pages (listed unverified in allowlist.ts, IM-19). */
export const KIE_MODELS = Object.freeze({
  cutout: "recraft/remove-background",
  background: "bytedance/seedream-v4-text-to-image",
  upscale: "topaz/image-upscale",
});
const PRESET_MODELS: Readonly<Record<ImagePreset, string>> = {
  background_remove: KIE_MODELS.cutout,
  studio_background_swap: `${KIE_MODELS.cutout}+${KIE_MODELS.background}`,
  upscale_2k: KIE_MODELS.upscale,
};

const CUTOUT_MIN_SIDE = 256, CUTOUT_MAX_SIDE = 4096; // TODO verify: cut-out input limits (256..4096 px).
const UPSCALE_FACTORS = [1, 2, 4, 8] as const, UPSCALE_TARGET = 2048; // TODO verify: upscaler factors & string form.
/** TODO verify: background model `image_size` presets and aspect ratios. */
const BACKGROUND_SIZES: readonly (readonly [string, number])[] = [
  ["square_hd", 1], ["portrait_4_3", 3 / 4], ["portrait_16_9", 9 / 16], ["landscape_4_3", 4 / 3], ["landscape_16_9", 16 / 9],
];
const TASK_ID = /^[A-Za-z0-9_-]{1,96}$/, SEPARATOR = ",";

export const upscaleFactor = (width: number, height: number): number =>
  UPSCALE_FACTORS.find((f) => Math.max(width, height) * f >= UPSCALE_TARGET) ?? UPSCALE_FACTORS[UPSCALE_FACTORS.length - 1]!;

export const backgroundSize = (width: number, height: number): string => {
  const ratio = width / height;
  return BACKGROUND_SIZES.reduce((best, s) =>
    Math.abs(Math.log(s[1] / ratio)) < Math.abs(Math.log(best[1] / ratio)) ? s : best)[0];
};

const SHAPES: Readonly<Record<ImagePreset, unknown>> = {
  background_remove: { v: 1, tasks: [{ model: KIE_MODELS.cutout, input: ["image"] }] },
  studio_background_swap: {
    v: 1,
    tasks: [
      { model: KIE_MODELS.cutout, input: ["image"] },
      { model: KIE_MODELS.background, input: ["prompt", "image_size", "image_resolution:1K", "max_images:1"] },
    ],
  },
  upscale_2k: { v: 1, tasks: [{ model: KIE_MODELS.upscale, input: ["image_url", "upscale_factor"] }], target: UPSCALE_TARGET },
};
/** TODO verify: Kie body `code` values; HTTP/body 4xx is definite refusal. */
const bodyCode = (body: Record<string, unknown> | null): number | null =>
  body && typeof body.code === "number" ? body.code : null;
type TaskState =
  | { readonly state: "pending" | "failed" | "unreadable" }
  | { readonly state: "success"; readonly url: string };

export function createKieImageWorkflowPort(config: KieAdapterConfig): ImageWorkflowPort {
  const { pollIntervalMs, timeoutMs, requestTimeoutMs } = validateVendorOptions("Kie.ai", config);
  const authed = { authorization: `Bearer ${config.apiKey}`, accept: "application/json" };
  const send = (url: string, init: RequestInit) => fetchSafe(config.fetch, KIE_HOSTS, url, init, requestTimeoutMs);

  async function upload(input: PresetInput): Promise<string> {
    // TODO verify: upload field names (variant ID only, no tenant data).
    const res = await send(UPLOAD_BASE64, {
      method: "POST", headers: { ...authed, "content-type": "application/json" },
      body: JSON.stringify({
        base64Data: dataUri(input.source.bytes, input.source.contentType), uploadPath: "zs-images",
        fileName: `${input.variantId}.${input.source.contentType.split("/")[1]}`,
      }),
    });
    if (!res) throw new ImageAdapterRefused("The Kie.ai upload could not be reached");
    const body = await readJsonObject(res), data = isObject(body?.data) ? body.data : null;
    const url = typeof data?.downloadUrl === "string" ? data.downloadUrl : null; // TODO verify: `data.downloadUrl`.
    if (!res.ok || (bodyCode(body) ?? 200) !== 200 || !url)
      throw new ImageAdapterRefused(`The Kie.ai upload failed (http_${res.status})`);
    return checkHostUrl(KIE_HOSTS, url, "Kie.ai upload").toString();
  }

  /** TODO verify: Kie documents no idempotency key for createTask; unknown outcomes are never resent. */
  async function submit(model: string, taskInput: Record<string, unknown>, known: string | null): Promise<string> {
    const unknown = (): never => { throw new ImageOutcomeUnknown(known, "The Kie.ai task's answer is unknown"); };
    const res = await send(CREATE_TASK, {
      method: "POST", headers: { ...authed, "content-type": "application/json" },
      body: JSON.stringify({ model, input: taskInput }),
    });
    if (!res || res.status >= 500) return unknown();
    const body = await readJsonObject(res), code = bodyCode(body);
    if ((res.status >= 400 && res.status < 500) || (code !== null && code >= 400 && code < 500))
      throw new ImageAdapterRefused(`Kie.ai refused the task (http_${res.status}, code_${code ?? "none"})`);
    if (!res.ok || (code !== null && code !== 200)) return unknown();
    const data = isObject(body?.data) ? body.data : null;
    const taskId = typeof data?.taskId === "string" ? data.taskId : "";
    return TASK_ID.test(taskId) ? taskId : unknown();
  }

  async function status(taskId: string): Promise<TaskState> {
    const res = await send(`${RECORD_INFO}?taskId=${encodeURIComponent(taskId)}`, { method: "GET", headers: authed });
    if (!res) return { state: "pending" };
    const body = await readJsonObject(res);
    if (!res.ok || bodyCode(body) !== 200) return { state: "pending" };
    const data = isObject(body?.data) ? body.data : null;
    const state = typeof data?.state === "string" ? data.state : "";
    if (state === "fail") return { state: "failed" };
    if (state !== "success") return { state: "pending" }; // TODO verify: pending states (waiting/queuing/generating).
    // TODO verify: `resultJson` is a JSON string `{"resultUrls": [...]}`.
    let result: unknown;
    try { result = JSON.parse(String(data?.resultJson)); } catch { return { state: "unreadable" }; }
    const urls = isObject(result) && Array.isArray(result.resultUrls) ? result.resultUrls : [];
    return typeof urls[0] === "string" ? { state: "success", url: urls[0] } : { state: "unreadable" };
  }

  async function settle(input: PresetInput, providerJobId: string, ids: readonly string[]): Promise<LookupResult> {
    const states: TaskState[] = [];
    for (const id of ids) states.push(await status(id));
    if (states.some((s) => s.state === "failed" || s.state === "unreadable")) return { state: "failed" };
    if (states.some((s) => s.state === "pending")) return { state: "pending" };
    const files: Uint8Array[] = [];
    for (const s of states) {
      const bytes = s.state === "success"
        ? await downloadFile(config.fetch, KIE_HOSTS, s.url, requestTimeoutMs, "Kie.ai result", "retry") : null;
      if (!bytes) return { state: "pending" };
      files.push(bytes);
    }
    const prov = {
      adapter: "kie" as const, modelId: PRESET_MODELS[input.preset],
      workflowHash: workflowHash("kie", input.preset, SHAPES[input.preset]),
      promptText: studioPrompt(input), providerJobId, vendorCostMicros: config.vendorCostMicros[input.preset],
    };
    return { state: "done", output: buildVendorOutput(input, files[0]!, files[1] ?? null, prov) };
  }

  function precheck(input: PresetInput): { width: number; height: number } {
    if (input.preset === "upscale_2k") {
      const info = readImageInfo(input.source.bytes);
      if (!info) throw new ImageAdapterRefused("Unreadable source image");
      return { width: info.width, height: info.height };
    }
    let decoded;
    try { decoded = decodePng(input.source.bytes); } catch { throw new ImageAdapterRefused("The source is not a readable PNG"); }
    if (Math.min(decoded.width, decoded.height) < CUTOUT_MIN_SIDE || Math.max(decoded.width, decoded.height) > CUTOUT_MAX_SIDE)
      throw new ImageAdapterRefused("The source is outside the cut-out model's size range");
    return { width: decoded.width, height: decoded.height };
  }

  return {
    adapter: "kie",
    modelId: (preset) => PRESET_MODELS[preset],
    async runPreset(input) {
      const { width, height } = precheck(input), imageUrl = await upload(input), ids: string[] = [];
      if (input.preset === "upscale_2k") {
        // TODO verify: input field names and string factor format.
        ids.push(await submit(KIE_MODELS.upscale,
          { image_url: imageUrl, upscale_factor: String(upscaleFactor(width, height)) }, null));
      } else {
        ids.push(await submit(KIE_MODELS.cutout, { image: imageUrl }, null));
        if (input.preset === "studio_background_swap") {
          // TODO verify: input fields; lost second answer keeps hold via pending lookup (IM-7).
          ids.push(await submit(KIE_MODELS.background, {
            prompt: studioPrompt(input), image_size: backgroundSize(width, height), image_resolution: "1K", max_images: 1,
          }, `${ids[0]!}${SEPARATOR}`));
        }
      }
      const providerJobId = ids.join(SEPARATOR);
      return pollUntilDone(config.clock, config.sleep, timeoutMs, pollIntervalMs, providerJobId, "Kie.ai task", async () => {
        const answer = await settle(input, providerJobId, ids);
        if (answer.state === "done") return answer.output;
        if (answer.state === "failed") throw new ImageAdapterRefused("Kie.ai reported the task failed");
        return null;
      });
    },
    async lookup(providerJobId, input) {
      const ids = providerJobId.split(SEPARATOR);
      const want = input.preset === "studio_background_swap" ? 2 : 1;
      if (ids.length !== want || !ids.every((id) => TASK_ID.test(id))) return { state: "pending" };
      try { return await settle(input, providerJobId, ids); }
      catch (error) { if (error instanceof ImageAdapterRefused) return { state: "failed" }; throw error; }
    },
  };
}
