// Signed POST /internal/connections/<op> and /internal/shopify/<op> (connections.md C-3, C-21..C-24, C-30).
import { Hono, type Context } from "hono";
import {
  apiErrorBody, CONNECTOR_NONCE_TTL_MS, handleConnectorOperation, handleShopifyOperation,
  isConnectorOperation, isShopifyOperation, verifyConnectorRequest,
  type ConnectionsWorker, type ConnectorEnv, type ShopifyWorkerOps,
} from "@zs/core";
import { responseHeaders } from "../response-headers.js";

const MAX_BODY_BYTES = 64 * 1024, OPERATION_BUDGET_MS = 25_000, READ_BUDGET_MS = 5_000;

/** Reads at most `max` bytes; returns null on overflow and throws on abort/timeout. */
export async function readCapped(stream: ReadableStream<Uint8Array> | null, max: number, signal: AbortSignal): Promise<Uint8Array | null> {
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  let onAbort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("The body read stopped"));
    if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
  });
  stopped.catch(() => undefined);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stopped]);
      if (done) break;
      total += value.byteLength;
      if (total > max) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
  } catch (e) { await reader.cancel().catch(() => undefined); throw e; }
  finally { signal.removeEventListener("abort", onAbort); }
  const out = new Uint8Array(total);
  for (let i = 0, off = 0; i < chunks.length; off += chunks[i++]!.byteLength) out.set(chunks[i]!, off);
  return out;
}

export async function readRequestBytes(
  c: Context, max: number, timeoutMs: number | undefined, tooLarge: 400 | 413,
): Promise<Uint8Array | Response> {
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > max) return c.json(apiErrorBody("ValidationFailed", "Request too large"), tooLarge);
  try {
    const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(timeoutMs ?? READ_BUDGET_MS)]);
    const bytes = await readCapped(c.req.raw.body, max, signal);
    return bytes === null ? c.json(apiErrorBody("ValidationFailed", "Request too large"), tooLarge) : bytes;
  } catch { return c.json(apiErrorBody("ValidationFailed", "Invalid request body"), 400); }
}

export interface SignedDispatchConfig {
  readonly env: ConnectorEnv; readonly secrets: { readonly current: string; readonly previous?: string };
  readonly clock: { now(): Date }; readonly readTimeoutMs?: number;
  readonly onRefused?: (op: string, reason: string) => void; readonly onError?: (e: unknown) => void;
}
/** C-3: bounded body, signature, then nonce, before `exec` sees anything. A failure is a bare 503. */
export const signedDispatch = (config: SignedDispatchConfig, offMessage: string) => async (
  c: Context, label: string, worker: Pick<ConnectionsWorker, "takeNonce">,
  exec: (body: string, signal: AbortSignal) => Promise<Response>,
): Promise<Response> => {
  const unavailable = () => c.json(apiErrorBody("Unavailable", offMessage), 503);
  c.header("Cache-Control", "no-store");
  const url = new URL(c.req.url);
  if (url.search !== "") return c.json(apiErrorBody("ValidationFailed", "No query string is accepted"), 400);
  const bytes = await readRequestBytes(c, MAX_BODY_BYTES, config.readTimeoutMs, 400);
  if (bytes instanceof Response) return bytes;
  let body: string;
  try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return c.json(apiErrorBody("ValidationFailed", "Invalid request body"), 400); }
  const verified = await verifyConnectorRequest({
    secrets: config.secrets, env: config.env, host: c.req.header("host") ?? url.host,
    method: c.req.method, path: url.pathname, headers: c.req.raw.headers, body, now: config.clock.now(),
    takeNonce: (jti, expiresAt) => worker.takeNonce(jti, expiresAt),
  }).catch((e: unknown) => { config.onError?.(e); return null; });
  if (verified === null) return unavailable();
  if (!verified.ok) {
    config.onRefused?.(label, verified.reason);
    return c.json(apiErrorBody("Unauthorized", "Invalid internal credentials"), 401);
  }
  try { return await exec(body, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(OPERATION_BUDGET_MS)])); }
  catch (e) { config.onError?.(e); return unavailable(); }
};

export function connectionsInternalRoutes(config: SignedDispatchConfig & {
  readonly worker: Pick<ConnectionsWorker, "link" | "complete" | "cancel" | "run" | "disconnect" | "takeNonce"> | null;
  readonly native?: ShopifyWorkerOps | null;
}) {
  const app = new Hono().use("*", responseHeaders);
  const notFound = (c: Context) => c.json(apiErrorBody("NotFound", "Route not found"), 404);
  const dispatch = signedDispatch(config, "Connections are unavailable");

  return app
    .post("/internal/connections/:operation", async (c) => {
      const { worker } = config, op = c.req.param("operation");
      if (!worker || !isConnectorOperation(op)) return notFound(c);
      return dispatch(c, op, worker, async (b, s) => {
        const out = await handleConnectorOperation(worker, op, b, s);
        return c.json(out.body, out.status, out.headers);
      });
    })
    .post("/internal/shopify/:operation", async (c) => {
      const { worker, native } = config, op = c.req.param("operation");
      if (!worker || !native || !isShopifyOperation(op)) return notFound(c);
      return dispatch(c, `shopify:${op}`, worker, async (b, s) => {
        const out = await handleShopifyOperation(native, op, b, s);
        return c.json(out.body, out.status);
      });
    })
    .notFound(notFound);
}
export { CONNECTOR_NONCE_TTL_MS };
