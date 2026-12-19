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
  CONNECTOR_TIMEOUT_MS, ConnectorUnavailable, createSignedRpcCaller, dispatchRpc, type SignedPortConfig,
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
const RPC = {
  link: [connectorLinkRequestSchema, connectorLinkResponseSchema],
  complete: [connectorCompleteRequestSchema, connectorCompleteResponseSchema],
  cancel: [connectorCancelRequestSchema, connectorCancelResponseSchema],
  run: [connectorRunRequestSchema, connectorRunResponseSchema],
  disconnect: [connectorDisconnectRequestSchema, connectorDisconnectResponseSchema],
} as const;
const MAX_RESPONSE_BYTES = 256 * 1024;

export function createHttpConnectorPort(config: HttpConnectorPortConfig): ConnectorPort {
  const call = createSignedRpcCaller(config, CONNECTOR_PATH_PREFIX, MAX_RESPONSE_BYTES, signConnectorRequest);
  const rpc = <K extends keyof typeof RPC>(op: K) => (r: z.infer<(typeof RPC)[K][0]>, s?: AbortSignal) =>
    call(op, r, RPC[op][1] as unknown as z.ZodType<never>, s);
  return {
    link: (r, s) => call<ConnectorLinkResult>("link", r, connectorLinkResponseSchema, s,
      (h, out) => (out.outcome === "refused" && h.get(BEFORE_PROVIDER_HEADER) === "1" ? { ...out, beforeProvider: true as const } : out)),
    complete: rpc("complete"), cancel: rpc("cancel"), run: rpc("run"), disconnect: rpc("disconnect"),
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
  try {
    const out = await dispatchRpc(RPC[operation][0], async (d, s) => {
      if (operation !== "link") return worker[operation](d, s);
      return await worker.link(d, s);
    }, rawBody, signal);
    if (operation !== "link" || out.status !== 200) return out;
    const { beforeProvider, ...body } = out.body as ConnectorLinkResult;
    return { status: 200, body, ...(beforeProvider === true ? { headers: { [BEFORE_PROVIDER_HEADER]: "1" } } : {}) };
  } catch (error) {
    if (error instanceof ComposioError) return { status: 502, body: { error: "provider_unavailable" } };
    throw error;
  }
}
