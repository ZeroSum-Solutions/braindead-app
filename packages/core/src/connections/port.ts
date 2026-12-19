// Connections C-1, C-3: ConnectorPort (signed HTTP client, local wrapper, and route dispatcher).
import {
  CONNECTOR_OPERATIONS, connectorCancelRequestSchema, connectorCancelResponseSchema, connectorCompleteRequestSchema,
  connectorCompleteResponseSchema, connectorDisconnectRequestSchema, connectorDisconnectResponseSchema,
  connectorLinkRequestSchema, connectorLinkResponseSchema, connectorRunRequestSchema, connectorRunResponseSchema,
  type ConnectorCompleteResponse, type ConnectorLinkResponse, type ConnectorOperation, type ConnectorRunResponse,
} from "@zs/contracts";
import type { z } from "zod";
import { ComposioError } from "./composio.js";
import {
  CONNECTOR_TIMEOUT_MS, ConnectorUnavailable, INVALID_BODY, createSignedRpcCaller, tryParseJson, type SignedPortConfig,
} from "./shared.js";
import { CONNECTOR_PATH_PREFIX, signConnectorRequest } from "./signing.js";
import type { ConnectionsWorker } from "./worker.js";

export { CONNECTOR_TIMEOUT_MS, ConnectorUnavailable };
export type ConnectorLinkRequest = z.infer<typeof connectorLinkRequestSchema>;
export type ConnectorCompleteRequest = z.infer<typeof connectorCompleteRequestSchema>;
export type ConnectorCancelRequest = z.infer<typeof connectorCancelRequestSchema>;
export type ConnectorRunRequest = z.infer<typeof connectorRunRequestSchema>;
export type ConnectorDisconnectRequest = z.infer<typeof connectorDisconnectRequestSchema>;
export type ConnectorCancelResponse = z.infer<typeof connectorCancelResponseSchema>;
export type ConnectorDisconnectResponse = z.infer<typeof connectorDisconnectResponseSchema>;
/** C-4: `beforeProvider` travels in a header outside the strict contract for independent API/worker deploys. */
export type ConnectorLinkResult = ConnectorLinkResponse & { readonly beforeProvider?: true };
export const BEFORE_PROVIDER_HEADER = "x-zs-link-before-provider";
export type HttpConnectorPortConfig = SignedPortConfig;
export interface ConnectorPort {
  link(request: ConnectorLinkRequest, signal?: AbortSignal): Promise<ConnectorLinkResult>;
  complete(request: ConnectorCompleteRequest, signal?: AbortSignal): Promise<ConnectorCompleteResponse>;
  cancel(request: ConnectorCancelRequest, signal?: AbortSignal): Promise<ConnectorCancelResponse>;
  run(request: ConnectorRunRequest, signal?: AbortSignal): Promise<ConnectorRunResponse>;
  disconnect(request: ConnectorDisconnectRequest, signal?: AbortSignal): Promise<ConnectorDisconnectResponse>;
}

type WorkerOps = Pick<ConnectionsWorker, "link" | "complete" | "cancel" | "run" | "disconnect">;
const MAX_RESPONSE_BYTES = 256 * 1024;
const OPS: Record<ConnectorOperation, { req: z.ZodType; call: (w: WorkerOps, d: never, s?: AbortSignal) => Promise<unknown> }> = {
  link: { req: connectorLinkRequestSchema, call: (w, d, s) => w.link(d, s) },
  complete: { req: connectorCompleteRequestSchema, call: (w, d, s) => w.complete(d, s) },
  cancel: { req: connectorCancelRequestSchema, call: (w, d, s) => w.cancel(d, s) },
  run: { req: connectorRunRequestSchema, call: (w, d, s) => w.run(d, s) },
  disconnect: { req: connectorDisconnectRequestSchema, call: (w, d, s) => w.disconnect(d, s) },
};

export function createHttpConnectorPort(config: HttpConnectorPortConfig): ConnectorPort {
  const call = createSignedRpcCaller(config, CONNECTOR_PATH_PREFIX, MAX_RESPONSE_BYTES, signConnectorRequest);
  return {
    link: (r, s) => call<ConnectorLinkResult>("link", r, connectorLinkResponseSchema, s,
      (h, out) => (out.outcome === "refused" && h.get(BEFORE_PROVIDER_HEADER) === "1" ? { ...out, beforeProvider: true as const } : out)),
    complete: (r, s) => call("complete", r, connectorCompleteResponseSchema, s),
    cancel: (r, s) => call("cancel", r, connectorCancelResponseSchema, s),
    run: (r, s) => call("run", r, connectorRunResponseSchema, s),
    disconnect: (r, s) => call("disconnect", r, connectorDisconnectResponseSchema, s),
  };
}
export const createLocalConnectorPort = (w: WorkerOps): ConnectorPort => ({
  link: (r, s) => w.link(r, s), complete: (r, s) => w.complete(r, s), cancel: (r, s) => w.cancel(r, s),
  run: (r, s) => w.run(r, s), disconnect: (r, s) => w.disconnect(r, s),
});
export const isConnectorOperation = (v: string): v is ConnectorOperation => (CONNECTOR_OPERATIONS as readonly string[]).includes(v);

/** Parses verified rawBody strictly; domain outcomes return 200, invalid body 400, uncaught ComposioError 502. */
export async function handleConnectorOperation(
  worker: WorkerOps, operation: ConnectorOperation, rawBody: string, signal?: AbortSignal,
): Promise<{ readonly status: 200 | 400 | 502; readonly body: unknown; readonly headers?: Readonly<Record<string, string>> }> {
  const json = tryParseJson(rawBody);
  const spec = OPS[operation];
  const parsed = json.ok ? spec.req.safeParse(json.value) : null;
  if (!parsed?.success) return INVALID_BODY;
  try {
    if (operation === "link") {
      const { beforeProvider, ...body } = await worker.link(parsed.data as ConnectorLinkRequest, signal);
      return { status: 200, body, ...(beforeProvider === true ? { headers: { [BEFORE_PROVIDER_HEADER]: "1" } } : {}) };
    }
    return { status: 200, body: await spec.call(worker, parsed.data as never, signal) };
  } catch (error) {
    if (error instanceof ComposioError) return { status: 502, body: { error: "provider_unavailable" } };
    throw error;
  }
}
