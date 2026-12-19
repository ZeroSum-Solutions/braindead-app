// Shared HTTP, validation, deadline, and HMAC helpers for delivery/ and calendar/.
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { secureUrlProblem } from "../edge/auth.js";
import type { ProviderSendOutcome } from "./provider.js";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;
export const TOO_LARGE = Symbol("too_large");
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "ENETUNREACH", "EHOSTUNREACH"]);
export const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
export const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** Reads up to `limit` bytes; returns null when exceeded (stream cancelled safely). */
async function readBody(res: Response, limit: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return size === 0 ? "" : Buffer.concat(chunks).toString("utf8");
}

export const readLimited = async (res: Response, limit: number): Promise<string> => (await readBody(res, limit)) ?? "";
export const readJson = async (res: Response, limit: number): Promise<unknown> => {
  const text = await readBody(res, limit);
  return text === null ? TOO_LARGE : text ? parseJson(text) : null;
};

export function connectionCode(error: unknown): string | null {
  let cur: unknown = error;
  for (let i = 0; i < 4 && cur && typeof cur === "object"; i += 1) {
    const { code, cause } = cur as { code?: unknown; cause?: unknown };
    if (typeof code === "string") return code;
    cur = cause;
  }
  return null;
}

export const secureUrlField = (label: string) => z.string().superRefine((value, ctx) => {
  const problem = secureUrlProblem(label, value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

export function parseOrThrow<T extends z.ZodType>(
  schema: T, value: unknown, prefix: string, vars?: Readonly<Record<string, string>>,
): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const detail = parsed.error.issues.map((i) =>
    `${vars ? (vars[String(i.path[0])] ?? i.path.join(".")) : (i.path.join(".") || "config")}: ${i.message}`).join("; ");
  throw new Error(`${prefix}: ${detail}`);
}

export function parseEnvKeys<T extends z.ZodType>(schema: T, env: unknown): z.infer<T> {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  throw new Error(`Invalid environment: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
}

export function classifyHttpOutcome(
  prefix: string, status: number, body: unknown,
  opts: { idKey: string; idRe: RegExp; errorSuffix: (b: unknown) => string | null; uncertain4xx?: readonly number[] },
): ProviderSendOutcome {
  if (status >= 200 && status < 300) {
    const id = asRecord(body)?.[opts.idKey];
    return typeof id === "string" && opts.idRe.test(id)
      ? { status: "accepted", providerMessageId: id }
      : { status: "uncertain", code: `${prefix}_unreadable_success` };
  }
  const suffix = opts.errorSuffix(body);
  const code = `${prefix}_${status}${suffix ? `_${suffix}` : ""}`;
  if (opts.uncertain4xx?.includes(status)) return { status: "uncertain", code };
  if (status === 400 || status === 413 || status === 422) return { status: "rejected", code };
  return { status: status >= 400 && status < 500 ? "failed" : "uncertain", code };
}

export async function postProvider(
  doFetch: Fetch, url: string, init: RequestInit, prefix: string, limit: number, signal: AbortSignal,
  classify: (status: number, body: unknown) => ProviderSendOutcome,
): Promise<ProviderSendOutcome> {
  let res: Response;
  try { res = await doFetch(url, { ...init, redirect: "manual", signal }); }
  catch (err) {
    if (signal.aborted) return { status: "uncertain", code: `${prefix}_timeout` };
    const code = connectionCode(err);
    if (code && NOT_SENT.has(code)) return { status: "failed", code: `${prefix}_connect_${code.toLowerCase()}` };
    return { status: "uncertain", code: code ? `${prefix}_network_${code.toLowerCase()}` : `${prefix}_network` };
  }
  return classify(res.status, parseJson(await readLimited(res, limit).catch(() => "")));
}

export async function runWithDeadline<T>(
  timeoutMs: number, work: (signal: AbortSignal) => Promise<T>,
  onTimeout: () => T | Promise<T>, onError: (error: unknown) => T | Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); Promise.resolve().then(onTimeout).then(resolve, reject); }, timeoutMs);
  });
  try { return await Promise.race([Promise.resolve().then(() => work(controller.signal)).catch(onError), timedOut]); }
  finally { clearTimeout(timer); }
}

export const parseWorkerConfig = <T extends z.ZodType>(schema: T, raw: unknown, label: string, Err: new (m: string) => Error) => {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Err(`Invalid ${label} worker config: ${parsed.error.message}`);
  return parsed.data;
};

export function anyHmacMatch(
  given: Buffer, secrets: { readonly current: string; readonly previous?: string | undefined },
  compute: (secret: string) => Buffer,
): boolean {
  let valid = false;
  for (const s of [secrets.current, secrets.previous]) {
    if (s === undefined) continue;
    const expected = compute(s);
    if (given.length === expected.length && timingSafeEqual(given, expected)) valid = true;
  }
  return valid;
}
