import { BROWSER_LIMITS, TenantDenied, browserEventInputSchema, browserFinishInputSchema } from "@zs/contracts";
import { createBrowserSession, validationError, type BrowserArtifactStore, type BrowserConfig, type BrowserRunnerService, type Lease } from "@zs/core";
import { bin, idempotencyKey as key, jsonBody as body, limitBody, makeApp, pid, routes, type AppContext } from "./request.js";
import { workerBearerAuth } from "./worker-auth.js";

export interface BrowserApiConfig {
  readonly config: BrowserConfig; readonly artifacts: BrowserArtifactStore;
  readonly runner?: { readonly token: string; readonly service: BrowserRunnerService };
}
export const browserRoutes = (browser: BrowserApiConfig, sessionFor: (c: AppContext) => ReturnType<typeof createBrowserSession>) => {
  void browser;
  return routes([
    ["get", "/", (c) => sessionFor(c).getStatus()],
    ["put", "/settings", async (c) => sessionFor(c).updateSettings(await body(c), key(c))],
    ["post", "/kill", async (c) => sessionFor(c).kill(await body(c), key(c))],
    ["post", "/resume", async (c) => sessionFor(c).resume(await body(c), key(c))],
    ["post", "/targets", async (c) => sessionFor(c).saveTarget(await body(c), key(c)), 201],
    ["post", "/runs", async (c) => sessionFor(c).requestRun(await body(c), key(c)), 201],
    ["get", "/runs", (c) => sessionFor(c).listRuns()],
    ["get", "/runs/:id", (c) => sessionFor(c).getRun(pid(c))],
  ], makeApp((a) => a.get("/runs/:id/artifacts/:artifactId", async (c) => {
    const file = await sessionFor(c).getArtifact(pid(c), pid(c, "artifactId"));
    return bin(c, file.bytes, file.contentType, file.bytes.byteLength, {
      "Content-Disposition": `attachment; filename="${file.name}"`, "X-Content-Type-Options": "nosniff",
    });
  })));
};
// BT-7: runner job interface secured by workerBearerAuth plus per-run Lease-Token.
export function browserRunnerRoutes(runner: NonNullable<BrowserApiConfig["runner"]>) {
  const leaseOf = (c: AppContext): Lease => {
    const token = c.req.header("Lease-Token");
    if (!token) throw new TenantDenied();
    return { runId: pid(c), token };
  };
  const parse = async <T>(c: AppContext, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Parameters<typeof validationError>[1] } } }) => {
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
      return c.json(await runner.service.putArtifact(leaseOf(c), { kind, name: c.req.query("name") ?? "", bytes: new Uint8Array(await c.req.arrayBuffer()) }), 201);
    })
    .post("/runs/:id/finish", async (c) => c.json(await runner.service.finish(leaseOf(c), await parse(c, browserFinishInputSchema)))));
}
