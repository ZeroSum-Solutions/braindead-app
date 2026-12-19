import { LEASE_TOKEN_HEADER, idempotencyKeySchema, listTranscriptionsQuerySchema, type TranscriptBody } from "@zs/contracts";
import { parseInput, type TranscriptionSession } from "@zs/core";
import { bin, idempotencyKey as rawKey, jsonBody as body, limitBody, makeApp, pid, routes, type AppContext } from "./request.js";
import { workerBearerAuth } from "./worker-auth.js";

export interface TranscriptionApiConfig { readonly workerToken: string }
export const workerAuth = (config: TranscriptionApiConfig) => workerBearerAuth("TRANSCRIPTION_WORKER_TOKEN", config.workerToken);
export function transcriptionRoutes(sessionFor: (c: AppContext) => TranscriptionSession) {
  const member = (c: AppContext) => sessionFor(c).forMember(c.var.session.principal);
  const key = (c: AppContext) => parseInput(idempotencyKeySchema, rawKey(c), "Idempotency-Key");
  return routes([
    ["post", "/uploads", async (c) => member(c).createUpload(await body(c), key(c)), 201],
    ["post", "/", async (c) => member(c).enqueue(await body(c), key(c)), 201],
    ["get", "/", async (c) => ({ items: await member(c).list(parseInput(listTranscriptionsQuerySchema, c.req.query()).limit) })],
    ["get", "/:id", (c) => member(c).get(pid(c))],
  ]);
}
export function workerRoutes(sessionFor: (c: AppContext) => TranscriptionSession) {
  const worker = (c: AppContext) => sessionFor(c).worker, lease = (c: AppContext) => c.req.header(LEASE_TOKEN_HEADER) ?? "";
  return routes([
    ["post", "/claim", async (c) => ({ job: await worker(c).claim() })],
    ["post", "/jobs/:id/heartbeat", (c) => worker(c).heartbeat(pid(c), lease(c))],
    ["post", "/jobs/:id/complete", async (c) => worker(c).complete(pid(c), lease(c), (await body(c)) as TranscriptBody)],
    ["post", "/jobs/:id/fail", async (c) => worker(c).fail(pid(c), lease(c), await body(c))],
  ], makeApp((a) => a.use("*", limitBody(2 * 1024 * 1024)).get("/jobs/:id/audio", async (c) => {
    const audio = await worker(c).audio(pid(c), lease(c));
    return bin(c, audio.body as ReadableStream<Uint8Array>, audio.contentType, audio.bytes);
  })));
}
