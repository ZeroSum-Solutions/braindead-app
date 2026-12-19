import {
  BROWSER_LIMITS, INTAKE_FILENAME_HEADER, INTAKE_LEASE_HEADER, INTAKE_MAX_BYTES, LEASE_TOKEN_HEADER, TenantDenied,
  browserEventInputSchema, browserFinishInputSchema, idempotencyKeySchema, listIntakeJobsQuerySchema,
  listTranscriptionsQuerySchema, type TranscriptBody,
} from "@zs/contracts";
import {
  createBrowserSession, parseInput, validationError, type BrowserArtifactStore, type BrowserConfig,
  type BrowserRunnerService, type DocumentIntakeSession, type Lease, type TranscriptionSession,
} from "@zs/core";
import {
  bin, idempotencyKey as rawKey, jsonBody as body, limitBody, makeApp, pid, routes, workerBearerAuth, type AppContext,
} from "./request.js";

export interface BrowserApiConfig {
  readonly config: BrowserConfig; readonly artifacts: BrowserArtifactStore;
  readonly runner?: { readonly token: string; readonly service: BrowserRunnerService };
}
export interface DocumentIntakeApiConfig { readonly workerToken: string }
export interface TranscriptionApiConfig { readonly workerToken: string }

const idemKey = (c: AppContext) => parseInput(idempotencyKeySchema, rawKey(c), "Idempotency-Key");
const headerFilename = (raw = "") => { try { return decodeURIComponent(raw); } catch { return raw; } };

export const browserRoutes = (_browser: BrowserApiConfig, sessionFor: (c: AppContext) => ReturnType<typeof createBrowserSession>) => routes([
  ["get", "/", (c) => sessionFor(c).getStatus()],
  ["put", "/settings", async (c) => sessionFor(c).updateSettings(await body(c), rawKey(c))],
  ["post", "/kill", async (c) => sessionFor(c).kill(await body(c), rawKey(c))],
  ["post", "/resume", async (c) => sessionFor(c).resume(await body(c), rawKey(c))],
  ["post", "/targets", async (c) => sessionFor(c).saveTarget(await body(c), rawKey(c)), 201],
  ["post", "/runs", async (c) => sessionFor(c).requestRun(await body(c), rawKey(c)), 201],
  ["get", "/runs", (c) => sessionFor(c).listRuns()],
  ["get", "/runs/:id", (c) => sessionFor(c).getRun(pid(c))],
], makeApp((a) => a.get("/runs/:id/artifacts/:artifactId", async (c) => {
  const file = await sessionFor(c).getArtifact(pid(c), pid(c, "artifactId"));
  return bin(c, file.bytes, file.contentType, file.bytes.byteLength, {
    "Content-Disposition": `attachment; filename="${file.name}"`, "X-Content-Type-Options": "nosniff",
  });
})));

// BT-7: runner job interface secured by workerBearerAuth plus per-run Lease-Token.
export function browserRunnerRoutes(runner: NonNullable<BrowserApiConfig["runner"]>) {
  const leaseOf = (c: AppContext): Lease => {
    const token = c.req.header("Lease-Token");
    if (!token) throw new TenantDenied();
    return { runId: pid(c), token };
  };
  const parse = async <T>(
    c: AppContext,
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Parameters<typeof validationError>[1] } } },
  ) => {
    const p = schema.safeParse(await body(c));
    if (!p.success) throw validationError("Invalid request", p.error.issues);
    return p.data;
  };
  return makeApp((a) => a.use("*", workerBearerAuth("BROWSER_RUNNER_TOKEN", runner.token))
    .post("/claim", async (c) => c.json({ claim: await runner.service.claim() }))
    .post("/runs/:id/control", async (c) => c.json(await runner.service.control(leaseOf(c))))
    .post("/runs/:id/events", limitBody(64 * 1024), async (c) =>
      c.json(await runner.service.appendEvent(leaseOf(c), await parse(c, browserEventInputSchema)), 201))
    .post("/runs/:id/artifacts", limitBody(BROWSER_LIMITS.maxPdfBytes + 1024, "File is too large"), async (c) => {
      const kind = c.req.query("kind");
      if (kind !== "invoice_pdf" && kind !== "screenshot") throw validationError("Invalid request", [{ path: ["kind"], message: "Unknown kind" }]);
      const bytes = new Uint8Array(await c.req.arrayBuffer());
      return c.json(await runner.service.putArtifact(leaseOf(c), { kind, name: c.req.query("name") ?? "", bytes }), 201);
    })
    .post("/runs/:id/finish", async (c) => c.json(await runner.service.finish(leaseOf(c), await parse(c, browserFinishInputSchema)))));
}

export const intakeWorkerAuth = (config: DocumentIntakeApiConfig) => workerBearerAuth("DOCUMENT_INTAKE_WORKER_TOKEN", config.workerToken);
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
  return routes([
    ["get", "/jobs", (c) => member(c).list(parseInput(listIntakeJobsQuerySchema, c.req.query()).limit)],
    ["get", "/jobs/:id", (c) => member(c).get(pid(c))],
    ["post", "/jobs/:id/apply", async (c) => member(c).proposeApply(pid(c), await body(c), rawKey(c)), 201],
    ["post", "/jobs/:id/discard", (c) => member(c).discard(pid(c), rawKey(c))],
  ], makeApp((a) => a.post("/uploads", limitBody(INTAKE_MAX_BYTES + 1, "The file is over 20 MiB", { reason: "file_too_large" }),
    async (c) => c.json(await member(c).upload({
      bytes: new Uint8Array(await c.req.arrayBuffer()), filename: headerFilename(c.req.header(INTAKE_FILENAME_HEADER)),
      contentType: c.req.header("Content-Type"),
    }, idemKey(c)), 201))));
}

export const workerAuth = (config: TranscriptionApiConfig) => workerBearerAuth("TRANSCRIPTION_WORKER_TOKEN", config.workerToken);
export function transcriptionRoutes(sessionFor: (c: AppContext) => TranscriptionSession) {
  const member = (c: AppContext) => sessionFor(c).forMember(c.var.session.principal);
  return routes([
    ["post", "/uploads", async (c) => member(c).createUpload(await body(c), idemKey(c)), 201],
    ["post", "/", async (c) => member(c).enqueue(await body(c), idemKey(c)), 201],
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
