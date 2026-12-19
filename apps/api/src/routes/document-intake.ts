import { INTAKE_FILENAME_HEADER, INTAKE_LEASE_HEADER, INTAKE_MAX_BYTES, idempotencyKeySchema, listIntakeJobsQuerySchema } from "@zs/contracts";
import { parseInput, type DocumentIntakeSession } from "@zs/core";
import { bin, idempotencyKey as rawKey, jsonBody as body, limitBody, makeApp, pid, routes, type AppContext } from "./request.js";
import { workerBearerAuth } from "./worker-auth.js";

export interface DocumentIntakeApiConfig { readonly workerToken: string }
export const intakeWorkerAuth = (config: DocumentIntakeApiConfig) => workerBearerAuth("DOCUMENT_INTAKE_WORKER_TOKEN", config.workerToken);
const headerFilename = (raw = "") => { try { return decodeURIComponent(raw); } catch { return raw; } };
export function intakeWorkerRoutes(sessionFor: (c: AppContext) => DocumentIntakeSession) {
  const worker = (c: AppContext) => sessionFor(c).worker, lease = (c: AppContext) => c.req.header(INTAKE_LEASE_HEADER) ?? "";
  return routes([
    ["post", "/claim", async (c) => ({ job: await worker(c).claim() })],
    ["post", "/jobs/:id/result", async (c) => worker(c).result(pid(c), lease(c), await body(c))],
  ], makeApp((a) => a.use("*", limitBody(32 * 1024 * 1024)).get("/jobs/:id/file", async (c) => {
    const bytes = await worker(c).file(pid(c), lease(c));
    return bin(c, bytes, "application/pdf", bytes.byteLength);
  })));
}
export function intakeMemberRoutes(sessionFor: (c: AppContext) => DocumentIntakeSession) {
  const member = (c: AppContext) => sessionFor(c).forMember(c.var.session.principal);
  const key = (c: AppContext) => parseInput(idempotencyKeySchema, rawKey(c), "Idempotency-Key");
  return routes([
    ["get", "/jobs", (c) => member(c).list(parseInput(listIntakeJobsQuerySchema, c.req.query()).limit)],
    ["get", "/jobs/:id", (c) => member(c).get(pid(c))],
    ["post", "/jobs/:id/apply", async (c) => member(c).proposeApply(pid(c), await body(c), rawKey(c)), 201],
    ["post", "/jobs/:id/discard", (c) => member(c).discard(pid(c), rawKey(c))],
  ], makeApp((a) => a.post("/uploads", limitBody(INTAKE_MAX_BYTES + 1, "The file is over 20 MiB", { reason: "file_too_large" }),
    async (c) => c.json(await member(c).upload({
      bytes: new Uint8Array(await c.req.arrayBuffer()), filename: headerFilename(c.req.header(INTAKE_FILENAME_HEADER)),
      contentType: c.req.header("Content-Type"),
    }, key(c)), 201))));
}
