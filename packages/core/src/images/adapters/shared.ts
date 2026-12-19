// IM-6, IM-9, IM-17..IM-21: shared fetch, bounds, polling, download and composite scaffolding for hosted adapters.
import { IMAGE_PRESETS, MEDIA_LIMITS, ValidationFailed, type ImagePreset } from "@zs/contracts";
import { asObj, readBoundedText, tryJson } from "../../common.js";
import { composite } from "../compose.js";
import { decodePng, encodeGrayPng, encodeRgbaPng, readImageInfo, resampleNearest, type RgbaImage } from "../png.js";
import { ImageAdapterRefused, ImageOutcomeUnknown, sha256Hex, type PortFile, type PresetInput, type PresetOutput } from "../port.js";

export interface VendorAdapterOptions {
  readonly apiKey: string; readonly fetch: typeof fetch; readonly clock: { now(): Date };
  readonly sleep: (ms: number) => Promise<void>;
  /** TODO verify: vendor cost per preset in micros of USD, from config. */
  readonly vendorCostMicros: Readonly<Record<ImagePreset, number>>;
  readonly pollIntervalMs?: number; readonly timeoutMs?: number; readonly requestTimeoutMs?: number;
}
const DEFAULT_POLL_INTERVAL_MS = 2_000, DEFAULT_TIMEOUT_MS = 120_000, MAX_JSON_BYTES = 1024 * 1024;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const dataUri = (bytes: Uint8Array, contentType: string) =>
  `data:${contentType};base64,${Buffer.from(bytes).toString("base64")}`;
export const studioPrompt = (input: PresetInput): string | null =>
  input.preset === "studio_background_swap"
    ? `Studio product photo background: ${String(input.params.backgroundDescription ?? "")}` : null;
export function validateVendorOptions(adapter: string, config: VendorAdapterOptions) {
  if (!config.apiKey) throw new ValidationFailed(`A ${adapter} API key is required`);
  for (const preset of IMAGE_PRESETS) {
    const cost = config.vendorCostMicros?.[preset];
    if (typeof cost !== "number" || !Number.isSafeInteger(cost) || cost < 0)
      throw new ValidationFailed(`The ${adapter} image adapter needs a vendor cost for ${preset} in config`);
  }
  return {
    pollIntervalMs: config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    requestTimeoutMs: config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  };
}
export function checkHostUrl(hosts: ReadonlySet<string>, url: string, label = "vendor"): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new ImageAdapterRefused(`The ${label} named an invalid URL`); }
  if (parsed.protocol !== "https:" || !hosts.has(parsed.hostname))
    throw new ImageAdapterRefused(`The ${label} named a host outside its list`);
  return parsed;
}
/** IM-6: HTTPS-only fetch to fixed hosts, never follows redirects, bounded by `timeoutMs`. */
export async function vendorFetch(
  fetcher: typeof fetch, hosts: ReadonlySet<string>, url: string,
  init: RequestInit = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const res = await fetcher(checkHostUrl(hosts, url).toString(),
    { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  if (res.status >= 300 && res.status < 400) throw new ImageAdapterRefused("The vendor answered with a redirect");
  return res;
}
/** Same as vendorFetch, but converts network/abort errors to null while propagating host/redirect refusals. */
export async function fetchSafe(
  fetcher: typeof fetch, hosts: ReadonlySet<string>, url: string, init: RequestInit, timeoutMs: number,
): Promise<Response | null> {
  try { return await vendorFetch(fetcher, hosts, url, init, timeoutMs); }
  catch (error) { if (error instanceof ImageAdapterRefused) throw error; return null; }
}
class BodyTooLarge extends Error {}
async function readBoundedBytes(res: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => undefined); throw new BodyTooLarge();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((total += value.byteLength) > limit) { await reader.cancel().catch(() => undefined); throw new BodyTooLarge(); }
    chunks.push(value);
  }
  const buf = Buffer.concat(chunks, total);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}
export async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const out = await readBoundedText(response, MAX_JSON_BYTES);
    const parsed = out.ok ? tryJson(out.text) : null;
    return parsed?.ok ? asObj(parsed.value) ?? null : null;
  } catch { return null; }
}
/** Downloads a result file without credentials; transient errors either retry (`null`) or throw unknown. */
export async function downloadFile(
  fetcher: typeof fetch, hosts: ReadonlySet<string>, url: string, timeoutMs: number,
  label: string, transient: "retry" | { readonly jobId: string },
): Promise<Uint8Array | null> {
  const onTransient = (msg: string): null => {
    if (transient === "retry") return null;
    throw new ImageOutcomeUnknown(transient.jobId, msg);
  };
  const res = await fetchSafe(fetcher, hosts, url, { method: "GET" }, timeoutMs);
  if (!res) return onTransient(`The ${label} file download was lost`);
  if (res.status >= 400 && res.status < 500)
    throw new ImageAdapterRefused(`The ${label} file is unavailable (HTTP ${res.status})`);
  if (!res.ok) return onTransient(`The ${label} file download failed`);
  let bytes: Uint8Array;
  try { bytes = await readBoundedBytes(res, MEDIA_LIMITS.fileBytes); } catch (error) {
    if (error instanceof BodyTooLarge) throw new ImageAdapterRefused(`The ${label} file has a bad size`);
    return onTransient(`The ${label} file download was lost`);
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MEDIA_LIMITS.fileBytes)
    throw new ImageAdapterRefused(`The ${label} file has a bad size`);
  return bytes;
}
export async function pollUntilDone<T>(
  clock: { now(): Date }, sleep: (ms: number) => Promise<void>, timeoutMs: number, pollIntervalMs: number,
  providerJobId: string, label: string, tick: () => Promise<T | null>,
): Promise<T> {
  const deadline = clock.now().getTime() + timeoutMs;
  for (;;) {
    const done = await tick();
    if (done !== null) return done;
    if (clock.now().getTime() >= deadline)
      throw new ImageOutcomeUnknown(providerJobId, `The ${label} did not finish in time`);
    await sleep(pollIntervalMs);
  }
}
const file = (bytes: Uint8Array): PortFile => ({ bytes, sha256: sha256Hex(bytes) });
export interface Provenance {
  readonly adapter: PresetOutput["provenance"]["adapter"]; readonly modelId: string; readonly workflowHash: string;
  readonly promptText: string | null; readonly providerJobId: string; readonly vendorCostMicros: number;
}
export function buildMatteOutput(
  input: PresetInput, cutoutPng: Uint8Array, backgroundPng: Uint8Array | null, provenance: Provenance,
): PresetOutput {
  let source, cutout;
  try { source = decodePng(input.source.bytes); } catch { throw new ImageAdapterRefused("The source is not a readable PNG"); }
  try { cutout = decodePng(cutoutPng); } catch { throw new ImageAdapterRefused("The vendor's cut-out is not a readable PNG"); }
  if (cutout.width !== source.width || cutout.height !== source.height)
    throw new ImageAdapterRefused("The vendor's cut-out changed size");
  const alpha = new Uint8Array(source.width * source.height);
  for (let p = 0; p < alpha.length; p += 1) alpha[p] = cutout.rgba[p * 4 + 3]!;
  let background: RgbaImage | null = null;
  if (input.preset === "studio_background_swap") {
    if (!backgroundPng) throw new ImageAdapterRefused("The vendor returned no background");
    try { background = resampleNearest(decodePng(backgroundPng), source.width, source.height, true); }
    catch { throw new ImageAdapterRefused("The vendor's background is not a readable PNG"); }
  }
  const image = composite(source, alpha, background), bytes = encodeRgbaPng(image);
  return {
    bytes, contentType: "image/png", width: image.width, height: image.height, sha256: sha256Hex(bytes),
    matte: file(encodeGrayPng(source.width, source.height, alpha)),
    background: background ? file(encodeRgbaPng(background)) : null, provenance,
  };
}
export function buildVendorOutput(
  input: PresetInput, primary: Uint8Array, background: Uint8Array | null, provenance: Provenance,
): PresetOutput {
  if (input.preset !== "upscale_2k") return buildMatteOutput(input, primary, background, provenance);
  const info = readImageInfo(primary);
  if (!info || (info.contentType !== "image/png" && info.contentType !== "image/webp"))
    throw new ImageAdapterRefused("The vendor's upscale is not a PNG or WebP");
  return {
    bytes: primary, contentType: info.contentType, width: info.width, height: info.height,
    sha256: sha256Hex(primary), matte: null, background: null, provenance,
  };
}
export const workflowHash = (adapter: string, preset: ImagePreset, shape: unknown): string =>
  sha256Hex(new TextEncoder().encode(`${adapter}:${preset}:${JSON.stringify(shape)}`));
export const provenanceFor = (
  adapter: Provenance["adapter"], modelId: string, shape: unknown, input: PresetInput,
  providerJobId: string, costs: Readonly<Record<ImagePreset, number>>,
): Provenance => ({
  adapter, modelId, workflowHash: workflowHash(adapter, input.preset, shape),
  promptText: studioPrompt(input), providerJobId, vendorCostMicros: costs[input.preset],
});
