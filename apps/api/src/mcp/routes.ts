// hub-access.md H-5, H-7, H-8: stateless Streamable HTTP `POST /mcp` for automation tokens ONLY.
// Check order: 405 -> 401 (tag) -> 413 (stream bytes) -> 429 (dual bucket) -> 401 (row) -> 404 (session) -> 400 (JSON-RPC).
import { Hono, type Context } from "hono";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  apiErrorBody, createAutomationInbound, createConnectionsTools, createTokenReads, mapError, parseInput,
  pruneTokenUsage, recordTokenUsage, type AutomationKeySecrets, type EdgeDependencies,
} from "@zs/core";
import type { ScopedDatabase } from "@zs/db";
import type { AppEnv } from "../app.js";
import type { RateLimit, RateLimiter } from "../public/limiter.js";
import { MCP_INSTRUCTIONS, ToolFailure, toolsFor, type ToolDefinition } from "./tools.js";

export const MCP_PATH = "/mcp", USAGE_PRUNE_EVERY_MS = 3_600_000, USAGE_WRITE_TIMEOUT_MS = 1_500;
export const MCP_MINUTE_LIMIT: RateLimit = { limit: 120, windowMs: 60_000 };
export const MCP_HOUR_LIMIT: RateLimit = { limit: 2_000, windowMs: 3_600_000 };
const BODY_LIMIT_BYTES = 64 * 1024, USAGE_PRUNE_TIMEOUT_MS = 5_000;
const SERVER_INFO = { name: "zs-business", version: "0.1.0" } as const;

export interface McpEdgeDependencies {
  readonly keySecrets: AutomationKeySecrets; readonly limiter: RateLimiter;
  readonly usage: { readonly db: ScopedDatabase; readonly clock: { now(): Date }; readonly timeoutMs?: number; readonly pruneEveryMs?: number };
  readonly report?: (error: unknown) => void;
}
interface ToolOutcome { reads: number; proposals: number; refused: boolean }
const rpcError = (c: Context, status: 400 | 404 | 405, code: number, message: string, headers: Record<string, string> = {}) =>
  c.json({ jsonrpc: "2.0", error: { code, message }, id: null }, status, headers);
const toolResult = (value: Record<string, unknown>, isError = false): CallToolResult => ({
  ...(isError ? { isError } : {}), content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value,
});
const isRpcCall = (b: unknown) => typeof b === "object" && b !== null && !Array.isArray(b)
  && (b as { jsonrpc?: unknown }).jsonrpc === "2.0" && typeof (b as { method?: unknown }).method === "string";

/** Shared H-7/H-15 dual-bucket token limiter; returns a 429 response when exhausted or null if allowed. */
export async function takeTokenLimit(
  c: Context<AppEnv>, limiter: RateLimiter, edge: EdgeDependencies,
  prefix: string, ref: { tenantId: string; tokenId: string }, minute: RateLimit, hour: RateLimit,
): Promise<Response | null> {
  const taken = await limiter.take([
    { key: `${prefix}-minute:${ref.tenantId}:${ref.tokenId}`, rule: minute },
    { key: `${prefix}-hour:${ref.tenantId}:${ref.tokenId}`, rule: hour },
  ], { signal: c.var.signal, remainingMs: edge.timeLeft ?? (() => Infinity) });
  return taken.ok ? null : c.json(apiErrorBody("RateLimited", "Too many requests"), 429, { "Retry-After": String(taken.retryAfterSeconds) });
}
/** Counts bytes on the stream (rejects false/missing Content-Length). Returns null if over `limit`. */
export async function readBodyBytes(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((total += value.byteLength) > limit) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
export async function readBody(request: Request, limit: number): Promise<string | null> {
  const bytes = await readBodyBytes(request, limit);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

function buildServer(
  tools: readonly ToolDefinition[], run: (t: ToolDefinition, args: unknown) => Promise<Record<string, unknown>>,
  outcome: ToolOutcome, fail: (err: unknown) => void,
): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS });
  const byName = new Map(tools.map((t) => [t.name, t]));
  const listed: Tool[] = tools.map(({ name, description, jsonSchema, annotations }) =>
    ({ name, description, inputSchema: jsonSchema as Tool["inputSchema"], annotations: { ...annotations } }));
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listed }));
  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const tool = byName.get(req.params.name);
    if (!tool) throw new McpError(ErrorCode.MethodNotFound, "Method not found");
    try {
      const out = await run(tool, req.params.arguments);
      if (tool.kind === "proposal") outcome.proposals += 1; else outcome.reads += 1;
      return toolResult(out);
    } catch (err) {
      if (err instanceof ToolFailure) { if (err.refusal) outcome.refused = true; return toolResult(err.value, true); }
      const mapped = mapError(err);
      if (mapped.status >= 500 || mapped.status === 401) fail(err); else outcome.refused = true;
      return toolResult(mapped.body as unknown as Record<string, unknown>, true);
    }
  });
  return server;
}

export function mcpRoutes(config: McpEdgeDependencies, requestEdge: (c: Context<AppEnv>) => EdgeDependencies) {
  const usageTimeoutMs = config.usage.timeoutMs ?? USAGE_WRITE_TIMEOUT_MS;
  const pruneEveryMs = config.usage.pruneEveryMs ?? USAGE_PRUNE_EVERY_MS;
  let lastPrune = 0, pruning = false;
  const budget = (ms: number) => {
    const started = performance.now();
    return { signal: AbortSignal.timeout(ms), remainingMs: () => ms - (performance.now() - started) };
  };
  const writeUsage = async (ref: { tenantId: string; tokenId: string }, delta: Parameters<typeof recordTokenUsage>[2]) => {
    const uEdge = { db: config.usage.db, clock: config.usage.clock };
    try { await recordTokenUsage(uEdge, ref, delta, budget(usageTimeoutMs)); } catch (err) { config.report?.(err); return; }
    const at = config.usage.clock.now().getTime();
    if (pruning || at - lastPrune < pruneEveryMs) return;
    pruning = true; lastPrune = at;
    try { await pruneTokenUsage(uEdge, budget(USAGE_PRUNE_TIMEOUT_MS)); } catch (err) { config.report?.(err); } finally { pruning = false; }
  };

  return new Hono<AppEnv>()
    .use("*", async (c, next) => { await next(); c.header("Cache-Control", "no-store"); })
    .post("/", async (c) => {
      const edge = requestEdge(c), inbound = createAutomationInbound(edge, config);
      const ref = inbound.verifyTag(c.req.header("Authorization"));
      const text = await readBody(c.req.raw, BODY_LIMIT_BYTES);
      if (text === null) return c.json(apiErrorBody("ValidationFailed", "Request body is too large"), 413);
      const tools: ToolOutcome = { reads: 0, proposals: 0, refused: false };
      let response: Response | undefined, failure: unknown;
      try {
        const limited = await takeTokenLimit(c, config.limiter, edge, "mcp", ref, MCP_MINUTE_LIMIT, MCP_HOUR_LIMIT);
        if (limited) return (response = limited);
        const principal = await inbound.principalFor(ref);
        if (c.req.header("Mcp-Session-Id") !== undefined)
          return (response = rpcError(c, 404, -32001, "Session not found: this endpoint keeps no sessions"));
        let body: unknown;
        try { body = JSON.parse(text); } catch { return (response = rpcError(c, 400, -32700, "Parse error: the body is not valid JSON")); }
        if (Array.isArray(body)) return (response = rpcError(c, 400, -32600, "Batch requests are not supported"));
        if (!isRpcCall(body)) return (response = rpcError(c, 400, -32600, "Invalid Request: the body is not a JSON-RPC request"));
        const reads = createTokenReads(edge);
        const connections = edge.connections ? createConnectionsTools(edge, principal.tenantId) : null;
        const server = buildServer(toolsFor(principal.scopes, { connections: connections !== null }), async (tool, args) => {
          const ctx = { principal, inbound, reads, connections, signal: c.var.signal };
          if (tool.scope !== "connections:read")
            return tool.run(parseInput(tool.inputSchema, args ?? {}, `arguments for ${tool.name}`) as never, ctx);
          // C-10: malformed connection-tool calls answer `invalid_arguments` after H-3's token guard.
          try { return await tool.run(parseInput(tool.inputSchema, args ?? {}, `arguments for ${tool.name}`) as never, ctx); }
          catch (err) {
            if (mapError(err).body.error.code !== "ValidationFailed") throw err;
            await reads.guard(principal, "connections:read");
            throw new ToolFailure("invalid_arguments");
          }
        }, tools, (err) => { failure ??= err; });
        const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
        try { await server.connect(transport); response = await transport.handleRequest(c.req.raw, { parsedBody: body }); }
        finally { await server.close().catch(() => undefined); }
        if (failure !== undefined) throw failure;
        return response;
      } catch (err) { failure = err; throw err; }
      finally {
        const status = failure !== undefined ? mapError(failure).status : response!.status;
        if (status !== 401) {
          const bodyErr = failure === undefined && response?.headers.get("content-type")?.includes("json")
            ? await response.clone().json().then((j: unknown) => typeof j === "object" && j !== null && "error" in j, () => false)
            : false;
          const refused = status === 429 || (status >= 400 && status < 500) || tools.refused || bodyErr;
          await writeUsage(ref, { requests: 1, reads: tools.reads, proposals: tools.proposals, refusals: refused ? 1 : 0 });
        }
      }
    })
    .all("/", (c) => rpcError(c, 405, -32000, "Method not allowed", { Allow: "POST", "Cache-Control": "no-store" }));
}
